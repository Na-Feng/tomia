import { BrowserWindow, dialog, ipcMain, Notification, shell, type IpcMainInvokeEvent, type WebContents } from "electron";
import type {
  DesktopAttentionLevel, DesktopDiagnosticsMeta, DesktopExportDiagnosticsInput, DesktopExportDiagnosticsResult,
  DesktopFocusTarget, DesktopNotifyPayload, DesktopRendererErrorPayload, DesktopThemeMode, DesktopUpdateState, WindowConnectionMeta,
} from "./types.js";

export interface DesktopIpcContext {
  connectionForSender(sender: WebContents): WindowConnectionMeta | undefined;
  windowForSender?(sender: WebContents): BrowserWindow | undefined;
  focusSender?(sender: WebContents): void;
  openConnectionManager(): void;
  switchConnection(id: string, newWindow?: boolean): void | Promise<void>;
  getUpdateState?: () => DesktopUpdateState | undefined;
  checkForUpdates?: () => DesktopUpdateState | void | Promise<DesktopUpdateState | void>;
  downloadUpdate?: () => DesktopUpdateState | void | Promise<DesktopUpdateState | void>;
  installUpdate?: () => boolean | Promise<boolean>;
  setUpdateAutoDownload?: (enabled: boolean) => DesktopUpdateState | void;
  setTheme?: (theme: DesktopThemeMode) => void;
  requestAttention?: (sender: WebContents, level: DesktopAttentionLevel) => boolean;
  setBadge?: (sender: WebContents, count: number) => boolean;
  openNotificationSettings?: () => Promise<boolean> | boolean;
  openLogsDir?: () => Promise<boolean> | boolean;
  exportDiagnostics?: (sender: WebContents, input?: DesktopExportDiagnosticsInput) => Promise<DesktopExportDiagnosticsResult>;
  reportRendererError?: (sender: WebContents, payload: DesktopRendererErrorPayload) => boolean;
  getDiagnosticsMeta?: (sender: WebContents) => DesktopDiagnosticsMeta;
}

export function registerDesktopIpc(context: DesktopIpcContext): void {
  ipcMain.handle("desktop:pick-directory", async (event, defaultPath) => {
    requireLocalConnection(event, context);
    const options = {
      properties: ["openDirectory"] as ["openDirectory"],
      ...(typeof defaultPath === "string" && defaultPath ? { defaultPath } : {}),
    };
    const window = context.windowForSender?.(event.sender) ?? BrowserWindow.fromWebContents(event.sender);
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0] ?? null;
  });

  ipcMain.handle("desktop:reveal-path", (event, targetPath) => {
    requireLocalConnection(event, context);
    if (typeof targetPath !== "string" || !targetPath.trim()) throw new Error("targetPath must be a non-empty string");
    shell.showItemInFolder(targetPath);
    return true;
  });

  ipcMain.handle("desktop:open-external", async (_event, rawUrl) => {
    if (typeof rawUrl !== "string") throw new Error("url must be a string");
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`Refusing to open non-http URL: ${url.protocol}`);
    await shell.openExternal(url.toString());
    return true;
  });

  ipcMain.handle("desktop:notify", (event, payload) => {
    requireConnection(event, context);
    if (!isNotifyPayload(payload)) throw new Error("notification payload requires title and body");
    if (!Notification.isSupported()) return false;
    const sender = event.sender;
    const notification = new Notification({ title: payload.title, body: payload.body });
    notification.on("click", () => {
      const window = context.windowForSender?.(sender) ?? BrowserWindow.fromWebContents(sender);
      if (!window || window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      context.focusSender?.(sender);
      const target: DesktopFocusTarget = {
        ...(payload.threadId ? { threadId: payload.threadId } : {}),
        ...(payload.runId ? { runId: payload.runId } : {}),
        ...(payload.taskId ? { taskId: payload.taskId } : {}),
      };
      if (target.threadId || target.runId || target.taskId) {
        sender.send("desktop:focus-target", target);
      }
      if (payload.threadId) sender.send("desktop:focus-thread", payload.threadId);
    });
    notification.show();
    return true;
  });

  ipcMain.handle("desktop:request-attention", (event, level) => {
    requireConnection(event, context);
    if (level !== null && level !== "informational" && level !== "critical") {
      throw new Error(`Invalid attention level: ${String(level)}`);
    }
    return context.requestAttention?.(event.sender, level) ?? false;
  });

  ipcMain.handle("desktop:set-badge", (event, count) => {
    requireConnection(event, context);
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
      throw new Error(`Invalid badge count: ${String(count)}`);
    }
    return context.setBadge?.(event.sender, Math.min(999, Math.trunc(count))) ?? false;
  });

  ipcMain.handle("desktop:open-notification-settings", async () => {
    return await context.openNotificationSettings?.() ?? false;
  });

  ipcMain.handle("desktop:open-connection-manager", (event) => {
    requireConnection(event, context);
    context.openConnectionManager();
    return true;
  });

  ipcMain.handle("desktop:switch-connection", async (event, id, newWindow) => {
    requireConnection(event, context);
    if (typeof id !== "string" || !id.trim()) throw new Error("connection id must be a non-empty string");
    await context.switchConnection(id, newWindow === true);
    return true;
  });

  ipcMain.handle("desktop:update-get-state", () => context.getUpdateState?.() ?? null);

  ipcMain.handle("desktop:check-for-updates", async () => {
    const result = await context.checkForUpdates?.();
    return result ?? true;
  });

  ipcMain.handle("desktop:download-update", async () => {
    const result = await context.downloadUpdate?.();
    return result ?? null;
  });

  ipcMain.handle("desktop:install-update", async () => (await context.installUpdate?.()) ?? false);

  ipcMain.handle("desktop:update-set-auto-download", (_event, enabled) => {
    if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
    return context.setUpdateAutoDownload?.(enabled) ?? null;
  });

  ipcMain.handle("desktop:set-theme", (_event, theme) => {
    if (theme !== "system" && theme !== "light" && theme !== "dark") throw new Error(`Invalid theme: ${String(theme)}`);
    context.setTheme?.(theme);
    return true;
  });

  ipcMain.handle("desktop:open-logs-dir", async () => {
    return await context.openLogsDir?.() ?? false;
  });

  ipcMain.handle("desktop:export-diagnostics", async (event, input) => {
    if (!context.exportDiagnostics) return { saved: false };
    return context.exportDiagnostics(event.sender, isExportInput(input) ? input : undefined);
  });

  ipcMain.handle("desktop:report-renderer-error", (event, payload) => {
    if (!isRendererErrorPayload(payload)) return false;
    return context.reportRendererError?.(event.sender, payload) ?? false;
  });

  ipcMain.handle("desktop:get-diagnostics-meta", (event) => {
    return context.getDiagnosticsMeta?.(event.sender) ?? null;
  });
}

function isRendererErrorPayload(value: unknown): value is DesktopRendererErrorPayload {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const source = record.source;
  if (source !== "error_boundary" && source !== "window_error" && source !== "unhandled_rejection") return false;
  return typeof record.message === "string" && record.message.trim().length > 0;
}

function isExportInput(value: unknown): value is DesktopExportDiagnosticsInput {
  return typeof value === "object" && value !== null;
}

function requireLocalConnection(event: IpcMainInvokeEvent, context: DesktopIpcContext): WindowConnectionMeta {
  const meta = requireConnection(event, context);
  if (meta.kind !== "local") throw new Error("Native file manager actions are only available for local connections");
  return meta;
}

function requireConnection(event: IpcMainInvokeEvent, context: DesktopIpcContext): WindowConnectionMeta {
  if (event.senderFrame !== event.sender.mainFrame) throw new Error("Desktop IPC is only available to the main frame");
  const meta = context.connectionForSender(event.sender);
  if (!meta) throw new Error("Unknown desktop window connection");
  return meta;
}

function isNotifyPayload(payload: unknown): payload is DesktopNotifyPayload {
  if (typeof payload !== "object" || payload === null) return false;
  const record = payload as Record<string, unknown>;
  return typeof record.title === "string"
    && typeof record.body === "string"
    && (record.threadId === undefined || typeof record.threadId === "string")
    && (record.runId === undefined || typeof record.runId === "string")
    && (record.taskId === undefined || typeof record.taskId === "string");
}

export interface ManagerIpcContext {
  isManagerSender(sender: WebContents): boolean;
  listConnections(): unknown;
  saveConnection(input: unknown): unknown;
  removeConnection(id: string): void;
  testConnection(input: unknown): Promise<unknown>;
  pairLan(input: unknown): Promise<unknown>;
  scanLan(): Promise<unknown>;
  openConnection(id: string, newWindow?: boolean): Promise<void>;
  disconnectConnection(id: string): Promise<void>;
  restartLocal(): Promise<void>;
}

export function registerManagerIpc(context: ManagerIpcContext): void {
  ipcMain.handle("manager:list", (event) => {
    requireManagerSender(event, context);
    return context.listConnections();
  });

  ipcMain.handle("manager:save", (event, input) => {
    requireManagerSender(event, context);
    return context.saveConnection(input);
  });

  ipcMain.handle("manager:remove", (event, id) => {
    requireManagerSender(event, context);
    if (typeof id !== "string" || !id.trim()) throw new Error("connection id must be a non-empty string");
    context.removeConnection(id);
    return true;
  });

  ipcMain.handle("manager:test", async (event, input) => {
    requireManagerSender(event, context);
    return context.testConnection(input);
  });

  ipcMain.handle("manager:pair-lan", async (event, input) => {
    requireManagerSender(event, context);
    return context.pairLan(input);
  });

  ipcMain.handle("manager:scan-lan", async (event) => {
    requireManagerSender(event, context);
    return context.scanLan();
  });

  ipcMain.handle("manager:open", async (event, id, newWindow) => {
    requireManagerSender(event, context);
    if (typeof id !== "string" || !id.trim()) throw new Error("connection id must be a non-empty string");
    await context.openConnection(id, newWindow === true);
    return true;
  });

  ipcMain.handle("manager:disconnect", async (event, id) => {
    requireManagerSender(event, context);
    if (typeof id !== "string" || !id.trim()) throw new Error("connection id must be a non-empty string");
    await context.disconnectConnection(id);
    return true;
  });

  ipcMain.handle("manager:restart-local", async (event) => {
    requireManagerSender(event, context);
    await context.restartLocal();
    return true;
  });
}

function requireManagerSender(event: IpcMainInvokeEvent, context: ManagerIpcContext): void {
  if (!context.isManagerSender(event.sender)) throw new Error("Connection manager IPC is only available to the manager window");
}

export interface TrayIpcContext {
  isTraySender(sender: WebContents): boolean;
  getState(): unknown;
  openConnection(id: string): Promise<void>;
  openManager(): void;
  restartLocal(): Promise<void>;
  checkForUpdates(): Promise<void>;
  installUpdate(): Promise<boolean>;
  copyLocalUrl(): boolean;
  openExternal(url: string): void;
  resize(height: number): void;
  hide(): void;
  quit(): void;
}

export function registerTrayIpc(context: TrayIpcContext): void {
  ipcMain.handle("tray:state", (event) => {
    requireTraySender(event, context);
    return context.getState();
  });

  ipcMain.handle("tray:open-connection", async (event, id) => {
    requireTraySender(event, context);
    if (typeof id !== "string" || !id.trim()) throw new Error("connection id must be a non-empty string");
    await context.openConnection(id);
    context.hide();
    return true;
  });

  ipcMain.handle("tray:open-manager", (event) => {
    requireTraySender(event, context);
    context.hide();
    context.openManager();
    return true;
  });

  ipcMain.handle("tray:restart-local", async (event) => {
    requireTraySender(event, context);
    await context.restartLocal();
    return true;
  });

  ipcMain.handle("tray:check-updates", async (event) => {
    requireTraySender(event, context);
    context.hide();
    await context.checkForUpdates();
    return true;
  });

  ipcMain.handle("tray:install-update", async (event) => {
    requireTraySender(event, context);
    context.hide();
    return await context.installUpdate();
  });

  ipcMain.handle("tray:copy-local-url", (event) => {
    requireTraySender(event, context);
    return context.copyLocalUrl();
  });

  ipcMain.handle("tray:open-external", (event, rawUrl) => {
    requireTraySender(event, context);
    if (typeof rawUrl !== "string") throw new Error("url must be a string");
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`Refusing to open non-http URL: ${url.protocol}`);
    context.hide();
    context.openExternal(url.toString());
    return true;
  });

  ipcMain.handle("tray:resize", (event, height) => {
    requireTraySender(event, context);
    if (typeof height === "number" && Number.isFinite(height)) context.resize(height);
    return true;
  });

  ipcMain.handle("tray:hide", (event) => {
    requireTraySender(event, context);
    context.hide();
    return true;
  });

  ipcMain.handle("tray:quit", (event) => {
    requireTraySender(event, context);
    context.hide();
    context.quit();
    return true;
  });
}

function requireTraySender(event: IpcMainInvokeEvent, context: TrayIpcContext): void {
  if (!context.isTraySender(event.sender)) throw new Error("Tray IPC is only available to the tray popover window");
}
