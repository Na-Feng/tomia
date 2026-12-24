import { app, BrowserWindow, clipboard, dialog, Menu, nativeImage, nativeTheme, safeStorage, screen, shell, Tray, type BrowserWindowConstructorOptions } from "electron";
import electronUpdaterPkg from "electron-updater";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ConnectionStore, createElectronCipher, type ConnectionUpsertInput } from "./connections.js";
import { resolveServerEntry, LocalDaemonHost } from "./daemon-host.js";
import { DesktopDiagnosticsController } from "./diagnostics-runtime.js";
import { resolveDesktopEnv } from "./env-path.js";
import { verifyHttpsConnection } from "./https-client.js";
import { applyPreparedTargetToWindow, pairAndSaveLanConnection, prepareRemoteTarget, scanAndRefreshLanHosts, type PreparedWindowTarget } from "./remote-session.js";
import { registerDesktopIpc, registerManagerIpc, registerTrayIpc } from "./ipc.js";
import { renderConnectionManagerPage } from "./manager-page.js";
import { computeTrayPopoverBounds, renderTrayPopoverPage, TRAY_POPOVER_MAX_HEIGHT, TRAY_POPOVER_MIN_HEIGHT, TRAY_POPOVER_WIDTH } from "./tray-page.js";
import { DesktopUpdateController } from "./updater.js";
import { SshTunnelManager } from "./ssh-tunnel.js";
import { readWindowStateFile, resolveWindowState, writeWindowStateFile } from "./window-state.js";
import { createWindowAttention, notificationSettingsUrl, resolveMacBundleId } from "./window-attention.js";
import { DesktopPetController } from "./pet-runtime.js";
import type { ConnectionProfile, ConnectionStatus, DaemonReadyInfo, DesktopThemeMode, DesktopUpdateState, TrayPopoverState, WindowConnectionMeta } from "./types.js";

const { autoUpdater } = electronUpdaterPkg as typeof import("electron-updater");
const TOMIA_REPO_URL = "https://github.com/Na-Feng/tomia";
const TOMIA_RELEASES_URL = `${TOMIA_REPO_URL}/releases`;
let localMeta: WindowConnectionMeta = { id: "local", name: "本机", kind: "local" };
const connectionByWebContents = new Map<number, WindowConnectionMeta>();
const workspaceWindows = new Set<BrowserWindow>();
const windowsByConnection = new Map<string, Set<BrowserWindow>>();
const connectionStates = new Map<string, { state: ConnectionStatus; error?: string }>();
const desktopPet = new DesktopPetController({ isLocalSender: (s) => connectionByWebContents.get(s.id)?.kind === "local", focusThread: (id) => { focusOrOpenMainWindow(); const win = id ? firstLiveWindow(localMeta.id) : undefined; if (win && id) { win.webContents.send("desktop:focus-target", { threadId: id }); win.webContents.send("desktop:focus-thread", id); } }, getDaemonFlags: () => ({ restarting: restartingLocal, disconnected: connectionStates.get(localMeta.id)?.state === "error" }), onPrefChanged: () => { if (trayWindow && !trayWindow.isDestroyed()) sendTrayState(); } });
const windowAttention = createWindowAttention({
  platform: process.platform,
  dock: {
    bounce: (type) => app.dock?.bounce(type) ?? -1,
    cancelBounce: (id) => { app.dock?.cancelBounce(id); },
  },
});

let connectionStore: ConnectionStore | undefined;
let sshTunnels: SshTunnelManager | undefined;
let daemonHost: LocalDaemonHost | undefined;
let daemonInfo: DaemonReadyInfo | undefined;
let mainWindow: BrowserWindow | undefined;
let managerWindow: BrowserWindow | undefined;
let trayWindow: BrowserWindow | undefined;
let trayPopoverHeight = 240;
let traySized = false;
let pendingTrayShow = false;
let pendingShowTimer: NodeJS.Timeout | undefined;
let trayBlurAt = 0;
let restartingLocal = false;
let appTheme: DesktopThemeMode = "dark";
let tray: Tray | undefined;
let desktopUpdater: DesktopUpdateController | undefined;
let quitting = false;
let stopping: Promise<void> | undefined;
let stopCompleted = false;
let activeLocalDataDir: string | undefined;
let pendingOpenUpdateModal = false;
let pendingOpenRemoteSettings = false;
let lastUpdateDownloaded = false;

const diagnostics = new DesktopDiagnosticsController({
  repoUrl: TOMIA_REPO_URL,
  getConnectionForSender: (sender) => connectionByWebContents.get(sender.id),
  getLocalMeta: () => localMeta,
  getDaemonInfo: () => daemonInfo,
  getLocalDataDir: () => activeLocalDataDir,
  getLocalDaemonState: () => connectionStates.get(localMeta.id)?.state ?? (daemonInfo ? "connected" : "idle"),
  isQuitting: () => quitting,
  openExternal: openExternalSafely,
});

function writeDesktopLog(event: string, fields: Record<string, unknown> = {}): void {
  diagnostics.writeLog(event, fields);
}

function reportErrorBox(title: string, error: unknown): void {
  void diagnostics.reportErrorDialog(title, error);
}

function windowChromeOptions(): BrowserWindowConstructorOptions {
  if (process.platform === "darwin") {
    return { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 12, y: 16 } };
  }
  const dark = nativeTheme.shouldUseDarkColors;
  return {
    titleBarStyle: "hidden",
    titleBarOverlay: { color: dark ? "#111113" : "#FFFFFF", symbolColor: dark ? "#ECECEF" : "#111113", height: 44 },
  };
}

function stateFilePath(): string {
  return resolve(app.getPath("userData"), "workspace-window-state.json");
}

export function openWorkspaceWindow(meta: WindowConnectionMeta, targetOrUrl: string | PreparedWindowTarget): BrowserWindow {
  const target: PreparedWindowTarget = typeof targetOrUrl === "string"
    ? { url: targetOrUrl, origin: new URL(targetOrUrl).origin }
    : targetOrUrl;
  const origin = target.origin;
  const areas = screen.getAllDisplays().map((display) => display.workArea);
  const primary = screen.getPrimaryDisplay().workArea;
  const ws = resolveWindowState(readWindowStateFile(stateFilePath()), areas, primary);
  const window = new BrowserWindow({
    width: ws.width,
    height: ws.height,
    ...(ws.x !== undefined && ws.y !== undefined ? { x: ws.x, y: ws.y } : {}),
    minWidth: 960,
    minHeight: 640,
    show: false,
    ...(loadAppIcon() ? { icon: loadAppIcon() } : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#111113" : "#FFFFFF",
    ...windowChromeOptions(),
    webPreferences: {
      preload: resolve(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      partition: `persist:conn-${meta.id}`,
      additionalArguments: [
        `--tomia-conn-id=${encodeURIComponent(meta.id)}`,
        `--tomia-conn-name=${encodeURIComponent(meta.name)}`,
        `--tomia-conn-kind=${encodeURIComponent(meta.kind)}`,
        `--tomia-app-version=${encodeURIComponent(app.getVersion())}`,
        `--tomia-app-packaged=${app.isPackaged ? "1" : "0"}`,
      ],
    },
  });
  const webContentsId = window.webContents.id;
  workspaceWindows.add(window);
  addWindowForConnection(meta.id, window);
  connectionByWebContents.set(webContentsId, meta);
  if (ws.maximized) window.maximize();
  let persistTimer: NodeJS.Timeout | undefined;
  const persistState = () => {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      if (window.isDestroyed()) return;
      try {
        const bounds = window.getNormalBounds();
        writeWindowStateFile(stateFilePath(), { ...bounds, maximized: window.isMaximized() });
      } catch (error) {
        console.error("failed to persist window state", error);
      }
    }, 400);
  };
  window.on("resize", persistState);
  window.on("move", persistState);
  window.on("maximize", persistState);
  window.on("unmaximize", persistState);
  window.on("focus", () => { windowAttention(window, null); });
  window.once("ready-to-show", () => window.show());
  window.on("close", (event) => {
    if (!quitting && workspaceWindows.size === 1 && workspaceWindows.has(window)) {
      event.preventDefault();
      window.hide();
    }
  });
  window.on("closed", () => {
    windowAttention(window, null);
    if (persistTimer) clearTimeout(persistTimer);
    workspaceWindows.delete(window);
    removeWindowForConnection(meta.id, window);
    connectionByWebContents.delete(webContentsId);
    if (mainWindow === window) mainWindow = undefined;
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    handleWindowOpen(window, url, origin);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (isExternalUrl(url, origin)) {
      event.preventDefault();
      openExternalSafely(url);
    }
  });
  window.webContents.on("did-finish-load", () => {
    if (desktopUpdater) window.webContents.send("desktop:update-state", desktopUpdater.getState());
    if (meta.id === localMeta.id && pendingOpenUpdateModal) {
      pendingOpenUpdateModal = false;
      window.webContents.send("desktop:open-update-modal");
    }
    if (meta.id === localMeta.id && pendingOpenRemoteSettings) {
      pendingOpenRemoteSettings = false;
      window.webContents.send("desktop:open-remote-settings");
    }
  });
  diagnostics.attachWindow(window, `workspace:${meta.id}`, true);
  void applyPreparedTargetToWindow(window, target)
    .then(() => window.loadURL(target.url))
    .catch((error) => {
      reportErrorBox("Tomia 工作台加载失败", error);
    });
  if (meta.id === localMeta.id && !mainWindow) mainWindow = window;
  return window;
}

function handleWindowOpen(window: BrowserWindow, url: string, origin: string): void {
  try {
    if (!isExternalUrl(url, origin)) {
      void window.loadURL(url).catch((error) => reportErrorBox("Tomia 页面打开失败", error));
      return;
    }
    openExternalSafely(url);
  } catch {
    return;
  }
}

function isExternalUrl(rawUrl: string, origin: string): boolean {
  try {
    return new URL(rawUrl).origin !== origin;
  } catch {
    return true;
  }
}

function openExternalSafely(rawUrl: string): void {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    void shell.openExternal(url.toString()).catch((error) => {
      reportErrorBox("无法打开外部链接", error);
    });
  } catch {
    return;
  }
}

function openConnectionManager(): void {
  if (daemonInfo) {
    const localWin = firstLiveWindow(localMeta.id);
    if (!localWin) { pendingOpenRemoteSettings = true; focusOrOpenMainWindow(); return; }
    if (localWin.isMinimized()) localWin.restore();
    localWin.show(); localWin.focus();
    if (localWin.webContents.isLoading()) localWin.webContents.once("did-finish-load", () => localWin.webContents.send("desktop:open-remote-settings"));
    else localWin.webContents.send("desktop:open-remote-settings");
    return;
  }
  if (managerWindow && !managerWindow.isDestroyed()) { managerWindow.show(); managerWindow.focus(); sendManagerStates(); return; }
  managerWindow = new BrowserWindow({
    width: 920, height: 720, minWidth: 720, minHeight: 560, ...(loadAppIcon() ? { icon: loadAppIcon() } : {}), ...windowChromeOptions(),
    webPreferences: { preload: resolve(import.meta.dirname, "manager-preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  managerWindow.setMenuBarVisibility(false);
  diagnostics.attachWindow(managerWindow, "manager");
  void managerWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(renderConnectionManagerPage())}`).catch((error) => reportErrorBox("连接管理器打开失败", error));
  managerWindow.webContents.once("did-finish-load", sendManagerStates);
  managerWindow.on("closed", () => { managerWindow = undefined; });
}

async function switchConnection(id: string, newWindow = false): Promise<void> {
  const store = requireStore();
  const profile = store.get(id);
  if (!profile) throw new Error(`连接不存在：${id}`);
  if (!newWindow) {
    const existing = firstLiveWindow(id);
    if (existing) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return;
    }
  }
  const target = profile.kind === "local"
    ? (() => { if (!daemonInfo) throw new Error("本机 Tomia Daemon 尚未就绪"); return daemonInfo.url; })()
    : await prepareRemoteTarget(profile, store, sshTunnels, setConnectionState);
  openWorkspaceWindow(metaFor(profile), target);
}

function testConnection(input: unknown): Promise<unknown> {
  const profile = requireStore().validate(input as ConnectionUpsertInput);
  const rawToken = typeof (input as { token?: unknown }).token === "string" && (input as { token: string }).token ? (input as { token: string }).token : undefined;
  const token = rawToken ?? requireStore().decryptToken(profile.id);
  if (profile.kind === "ssh") {
    if (!sshTunnels) throw new Error("SSH tunnel manager is not initialized");
    return sshTunnels.test(profile, token);
  }
  if (profile.kind === "https") {
    if (!token) throw new Error("HTTPS connection test requires an access token");
    return verifyHttpsConnection(profile.baseUrl, token, profile.allowInsecureHttp === true);
  }
  throw new Error("Only SSH and HTTPS connections can be tested");
}

function saveConnection(input: unknown): boolean {
  const profile = requireStore().upsert(input as ConnectionUpsertInput);
  if (profile.kind === "local") localMeta = metaFor(profile);
  sendManagerStates();
  return true;
}

function removeConnection(id: string): void {
  requireStore().remove(id);
  for (const window of windowsByConnection.get(id) ?? []) {
    if (!window.isDestroyed()) window.destroy();
  }
  connectionStates.delete(id);
  if (id !== "local") void sshTunnels?.disconnect(id).catch((error) => showError("断开 SSH 隧道失败", error));
  sendManagerStates();
}

async function disconnectConnection(id: string): Promise<void> {
  const profile = requireStore().get(id);
  if (!profile) throw new Error(`连接不存在：${id}`);
  if (profile.kind !== "ssh") {
    setConnectionState(id, "idle");
    return;
  }
  if (!sshTunnels) throw new Error("SSH tunnel manager is not initialized");
  await sshTunnels.disconnect(id);
}

function listConnections(): unknown {
  return requireStore().list(connectionStates);
}

function createApplicationMenu(): void {
  const isMac = process.platform === "darwin";
  const showAbout = () => {
    void dialog.showMessageBox({
      type: "info",
      title: "关于 Tomia",
      message: `Tomia v${app.getVersion()}`,
      detail: `无头多智能体研发编排与交互工作台。\n${TOMIA_REPO_URL}`,
      buttons: ["打开 GitHub 仓库", "关闭"],
      defaultId: 1,
      cancelId: 1,
    }).then((choice) => {
      if (choice.response === 0) openExternalSafely(TOMIA_REPO_URL);
    });
  };
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { label: "关于 Tomia", click: showAbout },
        { type: "separator" as const },
        { label: updateMenuLabel(), click: onUpdateMenuItem },
        { label: "远程与连接…", click: openConnectionManager },
        { label: "重启本机引擎", click: () => { void restartLocalDaemon(); } },
        { type: "separator" as const },
        { role: "services" as const },
        { type: "separator" as const },
        { role: "hide" as const },
        { role: "hideOthers" as const },
        { role: "unhide" as const },
        { type: "separator" as const },
        { label: "完全退出 Tomia", accelerator: "Command+Q", click: () => { quitting = true; app.quit(); } },
      ],
    }] : []),
    {
      label: "编辑",
      submenu: [
        { role: "undo" }, { role: "redo" }, { type: "separator" },
        { role: "cut" }, { role: "copy" }, { role: "paste" },
        ...(isMac ? [{ role: "pasteAndMatchStyle" as const }, { role: "delete" as const }, { role: "selectAll" as const }] : [{ role: "delete" as const }, { type: "separator" as const }, { role: "selectAll" as const }]),
      ],
    },
    {
      label: "视图",
      submenu: [
        { role: "reload" }, { role: "forceReload" }, { role: "toggleDevTools" },
        { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
        { type: "separator" }, { role: "togglefullscreen" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { label: "远程与连接…", click: openConnectionManager },
        { label: "桌面宠物", type: "checkbox", checked: desktopPet.isEnabled(), click: () => desktopPet.setEnabled(!desktopPet.isEnabled()) },
        { type: "separator" },
        { role: "minimize" }, { role: "zoom" },
        ...(isMac ? [{ type: "separator" as const }, { role: "front" as const }] : [{ role: "close" as const }]),
      ],
    },
    {
      label: "帮助",
      submenu: [
        { label: "导出诊断包…", click: () => { void diagnostics.exportBundle(); } },
        { label: "打开日志目录", click: () => { void diagnostics.openLogsDir(); } },
        { label: "反馈问题 (GitHub Issue)", click: () => diagnostics.openFeedbackIssue() },
        { type: "separator" },
        { label: "GitHub 仓库", click: () => openExternalSafely(TOMIA_REPO_URL) },
        { label: "发布日志与下载", click: () => openExternalSafely(TOMIA_RELEASES_URL) },
        ...(!isMac ? [
          { type: "separator" as const },
          { label: updateMenuLabel(), click: onUpdateMenuItem },
          { label: "关于 Tomia", click: showAbout },
        ] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function buildTrayContextMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: "打开工作台", click: () => { void switchConnection(localMeta.id).catch((error) => showError("打开工作台失败", error)); } },
    { label: "远程与连接…", click: openConnectionManager },
    { label: "桌面宠物", type: "checkbox", checked: desktopPet.isEnabled(), click: () => desktopPet.setEnabled(!desktopPet.isEnabled()) },
    { type: "separator" },
    { label: "导出诊断包…", click: () => { void diagnostics.exportBundle(); } },
    { label: "打开日志目录", click: () => { void diagnostics.openLogsDir(); } },
    { label: "反馈问题…", click: () => diagnostics.openFeedbackIssue() },
    { type: "separator" },
    { label: updateMenuLabel(), click: onUpdateMenuItem },
    { label: "重启本机引擎", enabled: !restartingLocal, click: () => { void restartLocalDaemon(); } },
    { type: "separator" },
    { label: "退出 Tomia", click: () => { quitting = true; app.quit(); } },
  ]);
}

function createTray(): void {
  tray = new Tray(loadTrayIcon());
  updateTrayTooltip();
  tray.on("click", () => toggleTrayPopover());
  tray.on("right-click", () => {
    hideTrayPopover();
    tray?.popUpContextMenu(buildTrayContextMenu());
  });
}

function updateTrayTooltip(): void {
  if (!tray) return;
  const status = connectionStates.get(localMeta.id)?.state;
  const label = restartingLocal ? "重启中" : status === "connected" ? "运行中" : status === "error" ? "异常" : "";
  tray.setToolTip(label ? `Tomia v${app.getVersion()} · ${label}` : `Tomia v${app.getVersion()}`);
}

function themeFilePath(): string {
  return resolve(app.getPath("userData"), "theme-pref.json");
}

function updatePrefFilePath(): string {
  return resolve(app.getPath("userData"), "update-pref.json");
}

function loadUpdateAutoDownload(): boolean {
  try {
    const raw = JSON.parse(readFileSync(updatePrefFilePath(), "utf8")) as { autoDownload?: unknown };
    if (typeof raw.autoDownload === "boolean") return raw.autoDownload;
  } catch { /* ignore */ }
  return true;
}

function saveUpdateAutoDownload(enabled: boolean): void {
  try {
    const target = updatePrefFilePath();
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify({ autoDownload: enabled }));
  } catch { /* ignore */ }
}

function loadSavedDesktopTheme(): DesktopThemeMode {
  try {
    const raw = JSON.parse(readFileSync(themeFilePath(), "utf8")) as { theme?: unknown };
    if (raw.theme === "light" || raw.theme === "dark" || raw.theme === "system") return raw.theme;
  } catch { /* ignore */ }
  return "dark";
}

function applyDesktopTheme(theme: DesktopThemeMode, persist = true): void {
  appTheme = theme;
  nativeTheme.themeSource = theme;
  if (persist) {
    try {
      const target = themeFilePath();
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify({ theme }));
    } catch { /* ignore */ }
  }
  if (process.platform !== "darwin") {
    const dark = nativeTheme.shouldUseDarkColors;
    for (const window of workspaceWindows) {
      if (!window.isDestroyed()) {
        window.setTitleBarOverlay?.({ color: dark ? "#111113" : "#FFFFFF", symbolColor: dark ? "#ECECEF" : "#111113", height: 44 });
      }
    }
  }
  sendTrayState(); desktopPet.pushState();
}

function buildTrayState(): TrayPopoverState {
  const localState = connectionStates.get(localMeta.id)?.state ?? (daemonInfo ? "connected" : "idle");
  const updateState = desktopUpdater?.getState();
  return {
    appVersion: app.getVersion(),
    theme: appTheme,
    resolvedTheme: nativeTheme.shouldUseDarkColors ? "dark" : "light",
    localStatus: localState,
    ...(daemonInfo ? { localPort: daemonInfo.port, localHost: daemonInfo.host } : {}),
    hasLocalUrl: Boolean(daemonInfo?.url),
    restarting: restartingLocal,
    connections: connectionStore ? connectionStore.list(connectionStates) : [],
    repoUrl: TOMIA_REPO_URL,
    ...(updateState && (updateState.phase === "downloading" || updateState.phase === "downloaded")
      ? {
        update: {
          phase: updateState.phase,
          ...(updateState.latestVersion ? { latestVersion: updateState.latestVersion } : {}),
          ...(updateState.progress ? { percent: Math.round(updateState.progress.percent) } : {}),
        },
      }
      : {}),
  };
}

function updateMenuLabel(): string {
  const state = desktopUpdater?.getState();
  if (state?.phase === "downloaded" && state.latestVersion) return `重启以更新到 v${state.latestVersion}`;
  return "检查更新…";
}

function onUpdateMenuItem(): void {
  const state = desktopUpdater?.getState();
  if (state?.phase === "downloaded") { void desktopUpdater?.installUpdate(); return; }
  void desktopUpdater?.checkForUpdatesInteractive();
}

function sendTrayState(): void {
  updateTrayTooltip(); desktopPet.pushState();
  if (!trayWindow || trayWindow.isDestroyed()) return;
  trayWindow.webContents.send("tray:state-changed", buildTrayState());
}

function ensureTrayWindow(): BrowserWindow {
  if (trayWindow && !trayWindow.isDestroyed()) return trayWindow;
  const isMac = process.platform === "darwin";
  trayWindow = new BrowserWindow({
    width: TRAY_POPOVER_WIDTH,
    height: trayPopoverHeight,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    transparent: true,
    hasShadow: true,
    ...(isMac ? { vibrancy: "popover", visualEffectState: "active", roundedCorners: true } : { backgroundColor: "#00000000" }),
    webPreferences: {
      preload: resolve(import.meta.dirname, "tray-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (isMac) trayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  trayWindow.on("blur", () => {
    trayBlurAt = Date.now();
    hideTrayPopover();
  });
  trayWindow.on("closed", () => {
    trayWindow = undefined;
    traySized = false;
    pendingTrayShow = false;
    if (pendingShowTimer) {
      clearTimeout(pendingShowTimer);
      pendingShowTimer = undefined;
    }
  });
  trayWindow.webContents.once("did-finish-load", () => sendTrayState());
  diagnostics.attachWindow(trayWindow, "tray");
  void trayWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(renderTrayPopoverPage({ vibrancy: isMac }))}`).catch((error) => {
    showError("托盘面板加载失败", error);
  });
  return trayWindow;
}

function positionTrayPopover(window: BrowserWindow): void {
  const trayBounds = tray ? tray.getBounds() : { x: 0, y: 0, width: 0, height: 0 };
  const hasTrayRect = trayBounds.width > 0 || trayBounds.height > 0;
  const display = hasTrayRect
    ? screen.getDisplayNearestPoint({ x: Math.round(trayBounds.x + trayBounds.width / 2), y: Math.round(trayBounds.y + trayBounds.height / 2) })
    : screen.getPrimaryDisplay();
  const bounds = computeTrayPopoverBounds(trayBounds, display.workArea, { width: TRAY_POPOVER_WIDTH, height: trayPopoverHeight }, process.platform);
  window.setBounds(bounds, false);
}

function showTrayPopoverNow(window: BrowserWindow): void {
  pendingTrayShow = false;
  if (pendingShowTimer) {
    clearTimeout(pendingShowTimer);
    pendingShowTimer = undefined;
  }
  if (window.isDestroyed()) return;
  positionTrayPopover(window);
  window.show();
  window.focus();
}

function hideTrayPopover(): void {
  pendingTrayShow = false;
  if (pendingShowTimer) {
    clearTimeout(pendingShowTimer);
    pendingShowTimer = undefined;
  }
  if (trayWindow && !trayWindow.isDestroyed() && trayWindow.isVisible()) trayWindow.hide();
}

function resizeTrayPopover(rawHeight: number): void {
  const nextHeight = Math.max(TRAY_POPOVER_MIN_HEIGHT, Math.min(TRAY_POPOVER_MAX_HEIGHT, Math.round(rawHeight)));
  const changed = Math.abs(nextHeight - trayPopoverHeight) > 1;
  trayPopoverHeight = nextHeight;
  traySized = true;
  if (!trayWindow || trayWindow.isDestroyed()) return;
  if (pendingTrayShow) {
    showTrayPopoverNow(trayWindow);
    return;
  }
  if (changed) positionTrayPopover(trayWindow);
}

function toggleTrayPopover(): void {
  if (trayWindow && !trayWindow.isDestroyed() && trayWindow.isVisible()) {
    hideTrayPopover();
    return;
  }
  if (Date.now() - trayBlurAt < 180) return;
  const window = ensureTrayWindow();
  sendTrayState();
  if (traySized) {
    showTrayPopoverNow(window);
    return;
  }
  pendingTrayShow = true;
  if (pendingShowTimer) clearTimeout(pendingShowTimer);
  pendingShowTimer = setTimeout(() => {
    if (pendingTrayShow && trayWindow && !trayWindow.isDestroyed()) showTrayPopoverNow(trayWindow);
  }, 200);
}

function loadAppIcon() {
  const candidates = [
    resolve(process.resourcesPath, "icon.png"),
    resolve(app.getAppPath(), "build", "icon.png"),
    resolve(process.resourcesPath, "server", "dist", "ui", "favicon.png"),
    resolve(app.getAppPath(), "..", "src", "ui", "assets", "favicon.png"),
    resolve(process.cwd(), "src", "ui", "assets", "favicon.png"),
  ];
  const iconPath = candidates.find((candidate) => existsSync(candidate));
  if (!iconPath) return undefined;
  const image = nativeImage.createFromPath(iconPath);
  return image.isEmpty() ? undefined : image;
}

function loadTrayIcon() {
  const templatePath = [
    resolve(process.resourcesPath, "trayTemplate.png"),
    resolve(app.getAppPath(), "build", "trayTemplate.png"),
  ].find((candidate) => existsSync(candidate));
  if (templatePath) {
    const template = nativeImage.createFromPath(templatePath);
    if (!template.isEmpty()) {
      template.setTemplateImage(true);
      return template;
    }
  }
  return loadAppIcon() ?? nativeImage.createEmpty();
}

async function restartLocalDaemon(): Promise<void> {
  if (!daemonHost || restartingLocal) return;
  restartingLocal = true;
  sendTrayState();
  try {
    daemonInfo = await daemonHost.restart();
    const windows = windowsByConnection.get(localMeta.id) ?? new Set<BrowserWindow>();
    for (const window of windows) {
      if (!window.isDestroyed()) await window.loadURL(daemonInfo.url);
    }
    if (windows.size === 0) openWorkspaceWindow(localMeta, daemonInfo.url);
    sendManagerStates();
  } catch (error) {
    reportErrorBox("重启本机引擎失败", error);
  } finally {
    restartingLocal = false;
    sendTrayState();
  }
}

function broadcastConnectionStatus(id: string, state: ConnectionStatus, error?: string): void {
  for (const window of workspaceWindows) {
    if (window.isDestroyed()) continue;
    const meta = connectionByWebContents.get(window.webContents.id);
    if (meta?.id === id) window.webContents.send("desktop:connection-status", { id, state, ...(error ? { error } : {}) });
  }
}

function setConnectionState(id: string, state: ConnectionStatus, error?: string): void {
  connectionStates.set(id, { state, ...(error ? { error } : {}) });
  broadcastConnectionStatus(id, state, error);
  sendManagerStates();
}

function sendManagerStates(): void {
  sendTrayState();
  if (!connectionStore) return;
  const list = connectionStore.list(connectionStates);
  if (managerWindow && !managerWindow.isDestroyed()) managerWindow.webContents.send("manager:states-changed", list);
  for (const win of windowsByConnection.get(localMeta.id) ?? []) {
    if (!win.isDestroyed()) win.webContents.send("manager:states-changed", list);
  }
}

function broadcastUpdateState(state: DesktopUpdateState): void {
  for (const window of workspaceWindows) {
    if (!window.isDestroyed()) window.webContents.send("desktop:update-state", state);
  }
}

function handleUpdateStateChange(state: DesktopUpdateState): void {
  broadcastUpdateState(state);
  sendTrayState();
  const downloaded = state.phase === "downloaded";
  if (downloaded !== lastUpdateDownloaded) {
    lastUpdateDownloaded = downloaded;
    createApplicationMenu();
  }
}

function openUpdateModalInWorkspace(): void {
  const target = [...workspaceWindows].find((window) => !window.isDestroyed() && window.isFocused())
    ?? [...workspaceWindows].find((window) => !window.isDestroyed());
  if (!target) {
    pendingOpenUpdateModal = true;
    focusOrOpenMainWindow();
    return;
  }
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
  if (target.webContents.isLoading()) {
    target.webContents.once("did-finish-load", () => {
      if (desktopUpdater) target.webContents.send("desktop:update-state", desktopUpdater.getState());
      target.webContents.send("desktop:open-update-modal");
    });
    return;
  }
  target.webContents.send("desktop:open-update-modal");
}

async function bootstrap(): Promise<void> {
  const t0 = Date.now();
  const step = (name: string) => {
    const at = Date.now();
    process.stdout.write(`STEP ${name} +${at - t0}ms @${at}\n`);
    writeDesktopLog("desktop.step", { name, elapsed_ms: at - t0 });
  };
  step("start");
  try {
    await app.whenReady();
    step("ready");
    app.setName("Tomia");
    writeDesktopLog("desktop.startup", {
      platform: process.platform,
      arch: process.arch,
      packaged: app.isPackaged,
      exec_path: process.execPath,
      resources_path: process.resourcesPath,
      user_data: app.getPath("userData"),
      argv: process.argv.slice(1),
      versions: { electron: process.versions.electron, node: process.versions.node },
    });
    applyDesktopTheme(loadSavedDesktopTheme(), false);
    step("theme");
    nativeTheme.on("updated", () => sendTrayState());
    const appIcon = loadAppIcon();
    if (process.platform === "darwin" && appIcon) app.dock?.setIcon(appIcon);
    step("icon");
    connectionStore = new ConnectionStore(resolve(app.getPath("userData"), "connections.json"), createElectronCipher(safeStorage));
    const localProfile = connectionStore.get("local");
    if (localProfile) localMeta = metaFor(localProfile);
    step("store");
    sshTunnels = new SshTunnelManager((id, state, error) => setConnectionState(id, state, error));
    const serverEntry = resolveServerEntry({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath() });
    const localDataDir = localProfile?.kind === "local" && localProfile.dataDir ? resolve(localProfile.dataDir) : resolve(app.getPath("userData"), "runtime");
    activeLocalDataDir = localDataDir;
    writeDesktopLog("daemon.starting", { server_entry: serverEntry, data_dir: localDataDir });
    daemonHost = new LocalDaemonHost({
      serverEntry,
      dataDir: localDataDir,
      env: resolveDesktopEnv(),
      onStateChange: (state, error) => {
        writeDesktopLog("daemon.state", { state, ...(error ? { error } : {}) });
        setConnectionState(localMeta.id, state, error);
      },
    });
    daemonInfo = await daemonHost.start();
    registerDesktopIpc({
      connectionForSender: (sender) => connectionByWebContents.get(sender.id),
      openConnectionManager,
      switchConnection,
      getUpdateState: () => desktopUpdater?.getState(),
      checkForUpdates: () => desktopUpdater?.checkForUpdates(),
      downloadUpdate: () => desktopUpdater?.downloadUpdate(),
      installUpdate: () => desktopUpdater?.installUpdate() ?? false,
      setUpdateAutoDownload: (enabled) => desktopUpdater?.setAutoDownload(enabled),
      setTheme: (theme) => applyDesktopTheme(theme, true),
      requestAttention: (sender, level) => {
        const target = BrowserWindow.fromWebContents(sender);
        return windowAttention(target ?? undefined, level);
      },
      setBadge: (count) => {
        try {
          if (process.platform === "darwin") app.dock?.setBadge(count > 0 ? String(count) : "");
          if (typeof app.setBadgeCount === "function") app.setBadgeCount(count);
          return true;
        } catch {
          return false;
        }
      },
      openNotificationSettings: async () => {
        const url = notificationSettingsUrl(process.platform, process.platform === "darwin" ? resolveMacBundleId() : undefined);
        if (!url) return false;
        try {
          await shell.openExternal(url);
          return true;
        } catch {
          return false;
        }
      },
      openLogsDir: () => diagnostics.openLogsDir(),
      exportDiagnostics: (sender, input) => diagnostics.exportBundle(sender, input),
      reportRendererError: (sender, payload) => diagnostics.recordRendererError(sender, payload),
      getDiagnosticsMeta: (sender) => diagnostics.getMeta(sender),
    });
    registerManagerIpc({
      isManagerSender: (sender) => (managerWindow !== undefined && !managerWindow.isDestroyed() && sender === managerWindow.webContents) || connectionByWebContents.get(sender.id)?.kind === "local",
      listConnections,
      saveConnection,
      removeConnection,
      testConnection,
      pairLan: async (input) => {
        const saved = await pairAndSaveLanConnection(requireStore(), input);
        sendManagerStates();
        return saved;
      },
      scanLan: async () => {
        const hosts = await scanAndRefreshLanHosts(requireStore());
        sendManagerStates();
        return hosts;
      },
      openConnection: switchConnection,
      disconnectConnection,
      restartLocal: restartLocalDaemon,
    });
    registerTrayIpc({
      isTraySender: (sender) => trayWindow !== undefined && !trayWindow.isDestroyed() && sender === trayWindow.webContents,
      getState: buildTrayState,
      openConnection: (id) => switchConnection(id, false),
      openManager: openConnectionManager,
      restartLocal: restartLocalDaemon,
      checkForUpdates: async () => { await desktopUpdater?.checkForUpdatesInteractive(); },
      installUpdate: async () => (await desktopUpdater?.installUpdate()) ?? false,
      copyLocalUrl: () => {
        if (!daemonInfo?.url) return false;
        clipboard.writeText(daemonInfo.url);
        return true;
      },
      openExternal: openExternalSafely,
      resize: resizeTrayPopover,
      hide: hideTrayPopover,
      quit: () => { quitting = true; app.quit(); },
    });
    createApplicationMenu(); desktopPet.registerIpc();
    step("daemon");
    createTray();
    step("tray");
    ensureTrayWindow();
    step("traywin");
    desktopUpdater = new DesktopUpdateController({
      isPackaged: app.isPackaged,
      currentVersion: app.getVersion(),
      releasesUrl: TOMIA_RELEASES_URL,
      updater: autoUpdater,
      onOpenUi: openUpdateModalInWorkspace,
      onStateChange: handleUpdateStateChange,
      onAutoDownloadChange: saveUpdateAutoDownload,
      autoDownload: loadUpdateAutoDownload(),
      onBeforeInstall: async () => {
        if (!stopCompleted) {
          if (!stopping) stopping = stopEngines();
          try {
            await stopping;
            stopCompleted = true;
          } catch (error) {
            stopping = undefined;
            throw error;
          }
        }
        quitting = true;
        if (trayWindow && !trayWindow.isDestroyed()) trayWindow.destroy(); desktopPet.destroy();
      },
      logError: (message, error) => writeDesktopLog("updater.error", {
        message,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
      }),
    });
    openWorkspaceWindow(localMeta, daemonInfo.url);
    step("window");
    desktopUpdater.initialize();
    step("updater");
  } catch (error) {
    await diagnostics.reportErrorDialog("Tomia 启动失败", error);
    app.quit();
  }
}

function focusOrOpenMainWindow(): void {
  if (!daemonInfo) return;
  void switchConnection(localMeta.id).catch((error) => showError("打开主窗口失败", error));
}

function requireStore(): ConnectionStore {
  if (!connectionStore) throw new Error("Connection store is not initialized");
  return connectionStore;
}

function metaFor(profile: ConnectionProfile): WindowConnectionMeta {
  return { id: profile.id, name: profile.name, kind: profile.kind };
}

function addWindowForConnection(id: string, window: BrowserWindow): void {
  let windows = windowsByConnection.get(id);
  if (!windows) {
    windows = new Set();
    windowsByConnection.set(id, windows);
  }
  windows.add(window);
}

function removeWindowForConnection(id: string, window: BrowserWindow): void {
  const windows = windowsByConnection.get(id);
  if (!windows) return;
  windows.delete(window);
  if (windows.size === 0) windowsByConnection.delete(id);
}

function firstLiveWindow(id: string): BrowserWindow | undefined {
  for (const window of windowsByConnection.get(id) ?? []) {
    if (!window.isDestroyed()) return window;
  }
  return undefined;
}

function showError(title: string, error: unknown): void {
  reportErrorBox(title, error);
}

async function stopEngines(): Promise<void> {
  const results = await Promise.allSettled([
    daemonHost ? daemonHost.stop() : Promise.resolve(),
    sshTunnels ? sshTunnels.stopAll() : Promise.resolve(),
  ]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
}

process.on("uncaughtException", (error) => {
  writeDesktopLog("desktop.uncaught_exception", { error: error.message, stack: error.stack });
  void diagnostics.reportErrorDialog("Tomia 主进程发生未捕获异常", error).finally(() => {
    quitting = true;
    app.quit();
  });
});

process.on("unhandledRejection", (reason) => {
  writeDesktopLog("desktop.unhandled_rejection", {
    error: reason instanceof Error ? reason.message : String(reason),
    ...(reason instanceof Error && reason.stack ? { stack: reason.stack } : {}),
  });
});

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => focusOrOpenMainWindow());
  app.on("activate", () => {
    if (![...workspaceWindows].some((window) => !window.isDestroyed() && window.isVisible())) focusOrOpenMainWindow();
  });
  app.on("before-quit", (event) => {
    quitting = true;
    desktopUpdater?.dispose();
    if (trayWindow && !trayWindow.isDestroyed()) trayWindow.destroy(); desktopPet.destroy();
    if (stopCompleted) return;
    event.preventDefault();
    if (!stopping) {
      stopping = stopEngines();
      void stopping.then(() => {
        stopCompleted = true;
        app.quit();
      }, (error) => {
        reportErrorBox("Tomia 停止失败", error);
        stopCompleted = true;
        app.quit();
      });
    }
  });
  void bootstrap();
}
