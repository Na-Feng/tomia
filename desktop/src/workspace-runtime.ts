import { app, BrowserWindow, ipcMain, Menu, WebContentsView, type WebContents } from "electron";
import { resolve } from "node:path";
import { applyPreparedTargetToContents, type PreparedWindowTarget } from "./remote-session.js";
import { renderWorkspacePage, WORKSPACE_BAR_HEIGHT } from "./workspace-page.js";
import type { ConnectionActivityStore } from "./connection-activity.js";
import type { ConnectionStatus, WindowConnectionMeta } from "./types.js";

export interface WorkspaceTab {
  window: BrowserWindow;
  view: WebContentsView;
  meta: WindowConnectionMeta;
  target: PreparedWindowTarget;
  loadError?: string;
}

interface WorkspaceHost {
  createWindow(): BrowserWindow;
  isQuitting(): boolean;
  activity: ConnectionActivityStore;
  connectionState(id: string): ConnectionStatus;
  registerTab(tab: WorkspaceTab): void;
  unregisterTab(tab: WorkspaceTab): void;
  loadedTab(tab: WorkspaceTab): void;
  attachContents(contents: WebContents, label: string): void;
  windowClosed(window: BrowserWindow): void;
  openManager(): void;
  openConnection(id: string, newWindow: boolean): Promise<void>;
  openExternal(url: string): void;
  reportError(title: string, error: unknown): void;
  log(event: string, fields: Record<string, unknown>): void;
}

const labels: Record<string, string> = { idle: "未连接", connecting: "连接中", connected: "已连接", reconnecting: "重连中", error: "异常", running: "运行中", waiting: "待确认", done: "已完成" };
const tabColors: Record<string, string> = {
  connected: "#54a879", running: "#668ad8", connecting: "#668ad8", reconnecting: "#668ad8",
  waiting: "#da9b38", error: "#d9797f", done: "#54a879",
};

export class DesktopWorkspaceController {
  private windows = new Map<BrowserWindow, { tabs: WorkspaceTab[]; active?: WorkspaceTab }>();
  private primary?: BrowserWindow;

  constructor(private readonly host: WorkspaceHost) {}

  registerIpc(): void {
    const shellWindow = (sender: WebContents): BrowserWindow => {
      const window = [...this.windows.keys()].find((win) => win.webContents === sender);
      if (!window) throw new Error("Workspace IPC is only available to the trusted shell");
      return window;
    };
    const tabFor = (window: BrowserWindow, id: unknown): WorkspaceTab => {
      const tab = this.windows.get(window)?.tabs.find((entry) => entry.view.webContents.id === id);
      if (!tab) throw new Error("Unknown workspace tab");
      return tab;
    };
    ipcMain.handle("workspace:state", (event) => this.state(shellWindow(event.sender)));
    ipcMain.handle("workspace:select", (event, id) => { this.focus(tabFor(shellWindow(event.sender), id)); return true; });
    ipcMain.handle("workspace:close", (event, id) => { this.close(tabFor(shellWindow(event.sender), id)); return true; });
    ipcMain.handle("workspace:cycle", (event, step) => {
      if (step !== -1 && step !== 1) throw new Error("Invalid tab cycle step");
      this.cycle(shellWindow(event.sender), step); return true;
    });
    ipcMain.handle("workspace:manager", (event) => { shellWindow(event.sender); this.host.openManager(); return true; });
    ipcMain.handle("workspace:menu", (event, id) => {
      const window = shellWindow(event.sender);
      const tab = tabFor(window, id);
      Menu.buildFromTemplate([
        { label: "在新窗口中打开", click: () => { void this.host.openConnection(tab.meta.id, true).catch((error) => this.host.reportError("打开连接失败", error)); } },
        { label: "重新加载", click: () => { void this.reload(tab, tab.target).catch((error) => this.host.reportError("加载连接失败", error)); } },
        { type: "separator" },
        { label: "关闭连接标签", enabled: tab.meta.kind !== "local", click: () => this.close(tab) },
      ]).popup({ window }); return true;
    });
  }

  private createWindow(): BrowserWindow {
    const window = this.host.createWindow();
    this.windows.set(window, { tabs: [] });
    this.primary ??= window;
    window.on("resize", () => this.layout(window));
    window.on("close", (event) => {
      if (!this.host.isQuitting() && this.windows.size === 1) { event.preventDefault(); window.hide(); }
    });
    window.on("closed", () => {
      for (const tab of [...(this.windows.get(window)?.tabs ?? [])]) this.disposeTab(tab);
      this.windows.delete(window);
      if (this.primary === window) this.primary = this.windows.keys().next().value;
      this.host.windowClosed(window);
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.on("will-attach-webview", (event) => event.preventDefault());
    this.host.attachContents(window.webContents, "workspace-shell");
    window.webContents.on("did-finish-load", () => this.broadcast());
    window.once("ready-to-show", () => { window.show(); this.active(window)?.view.webContents.focus(); });
    void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(renderWorkspacePage(process.platform))}`)
      .catch((error) => this.host.reportError("连接标签栏加载失败", error));
    return window;
  }

  open(meta: WindowConnectionMeta, target: PreparedWindowTarget, newWindow = false): WorkspaceTab {
    if (!newWindow) {
      const existing = this.findConnection(meta.id);
      if (existing) { this.focus(existing); return existing; }
    }
    const window = newWindow || !this.primary || this.primary.isDestroyed() ? this.createWindow() : this.primary;
    const view = new WebContentsView({ webPreferences: {
      preload: resolve(import.meta.dirname, "preload.cjs"),
      contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false,
      partition: `persist:conn-${meta.id}`,
      additionalArguments: [
        `--tomia-conn-id=${encodeURIComponent(meta.id)}`, `--tomia-conn-name=${encodeURIComponent(meta.name)}`,
        `--tomia-conn-kind=${meta.kind}`, `--tomia-app-version=${encodeURIComponent(app.getVersion())}`,
        `--tomia-app-packaged=${app.isPackaged ? "1" : "0"}`, "--tomia-workspace-tab=1",
      ],
    } });
    const tab: WorkspaceTab = { window, view, meta, target };
    this.windows.get(window)!.tabs.push(tab);
    window.contentView.addChildView(view);
    this.host.registerTab(tab);
    const contents = view.webContents;
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.setWindowOpenHandler(({ url }) => {
      if (this.sameOrigin(url, tab.target.origin)) void contents.loadURL(url).catch((error) => this.host.reportError("页面打开失败", error));
      else this.host.openExternal(url);
      return { action: "deny" };
    });
    const guard = (event: Electron.Event, url: string) => {
      if (this.sameOrigin(url, tab.target.origin)) return;
      event.preventDefault(); this.host.openExternal(url);
    };
    contents.on("will-navigate", guard);
    contents.on("will-redirect", guard);
    contents.on("did-finish-load", () => {
      if (this.sameOrigin(contents.getURL(), tab.target.origin)) this.host.loadedTab(tab);
      this.broadcast();
    });
    contents.on("render-process-gone", (_event, details) => {
      tab.loadError = `界面进程退出：${details.reason}，右键标签可重新加载`;
      this.host.unregisterTab(tab); this.broadcast();
    });
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      if (input.control && input.key === "Tab") { event.preventDefault(); this.cycle(window, input.shift ? -1 : 1); }
      if ((process.platform === "darwin" ? input.meta : input.control) && input.key.toLowerCase() === "w") {
        event.preventDefault(); if (tab.meta.kind === "local") window.close(); else this.close(tab);
      }
    });
    this.host.attachContents(contents, `connection:${meta.id}`);
    this.focus(tab);
    void this.reload(tab, target).catch((error) => this.host.reportError("工作台加载失败", error));
    return tab;
  }

  async reload(tab: WorkspaceTab, target: PreparedWindowTarget): Promise<void> {
    const contents = tab.view.webContents;
    if (contents.isDestroyed()) return;
    tab.target = target; tab.loadError = undefined;
    this.host.registerTab(tab);
    try {
      await applyPreparedTargetToContents(contents, target);
      if (!contents.isDestroyed()) await contents.loadURL(target.url);
    } catch (error) {
      if (contents.isDestroyed()) return;
      tab.loadError = error instanceof Error ? error.message : String(error);
      this.host.log("workspace.load_failed", { connection_id: tab.meta.id, error: tab.loadError });
      throw error;
    } finally { this.broadcast(); }
  }

  private sameOrigin(url: string, origin: string): boolean {
    try { return new URL(url).origin === origin; } catch { return false; }
  }

  private layout(window: BrowserWindow): void {
    if (window.isDestroyed()) return;
    const [width = 0, height = 0] = window.getContentSize();
    const active = this.active(window);
    for (const tab of this.windows.get(window)?.tabs ?? []) {
      tab.view.setVisible(tab === active);
      tab.view.setBounds({ x: 0, y: WORKSPACE_BAR_HEIGHT, width, height: Math.max(0, height - WORKSPACE_BAR_HEIGHT) });
    }
  }

  focus(tab: WorkspaceTab): void {
    if (tab.window.isDestroyed() || tab.view.webContents.isDestroyed()) return;
    const state = this.windows.get(tab.window);
    if (!state) return;
    state.active = tab;
    this.layout(tab.window);
    tab.window.setTitle(`Tomia · ${tab.meta.name}${tab.meta.kind === "local" ? "" : ` · ${tab.meta.kind.toUpperCase()}`}`);
    if (tab.window.isMinimized()) tab.window.restore();
    tab.window.show(); tab.window.focus(); tab.view.webContents.focus();
    this.broadcast();
    this.host.log("workspace.tab_selected", { connection_id: tab.meta.id, source_id: tab.view.webContents.id });
  }

  private cycle(window: BrowserWindow, step: number): void {
    const state = this.windows.get(window);
    if (!state?.tabs.length) return;
    const index = state.active ? state.tabs.indexOf(state.active) : 0;
    const next = state.tabs[(index + step + state.tabs.length) % state.tabs.length];
    if (next) this.focus(next);
  }

  close(tab: WorkspaceTab, force = false): void {
    if (!force && tab.meta.kind === "local") return;
    const state = this.windows.get(tab.window);
    if (!state) return;
    const index = state.tabs.indexOf(tab);
    if (index < 0) return;
    this.disposeTab(tab);
    state.tabs.splice(index, 1);
    if (state.active === tab) state.active = state.tabs[Math.max(0, index - 1)];
    if (!state.tabs.length) tab.window.destroy();
    else if (state.active) this.focus(state.active);
    this.broadcast();
  }

  private disposeTab(tab: WorkspaceTab): void {
    this.host.unregisterTab(tab);
    if (!tab.window.isDestroyed()) tab.window.contentView.removeChildView(tab.view);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false });
    this.host.log("workspace.tab_closed", { connection_id: tab.meta.id });
  }

  allTabs(): WorkspaceTab[] { return [...this.windows.values()].flatMap((state) => state.tabs); }
  findConnection(id: string): WorkspaceTab | undefined { return this.allTabs().find((tab) => tab.meta.id === id && !tab.view.webContents.isDestroyed()); }
  findSender(sender: WebContents): WorkspaceTab | undefined { return this.allTabs().find((tab) => tab.view.webContents === sender); }
  active(window?: BrowserWindow): WorkspaceTab | undefined {
    const target = window ?? [...this.windows.keys()].find((win) => win.isFocused()) ?? this.primary;
    return target ? this.windows.get(target)?.active : undefined;
  }
  send(channel: string, payload: unknown, connectionId?: string): void {
    for (const tab of this.allTabs()) if (!tab.view.webContents.isDestroyed() && (!connectionId || tab.meta.id === connectionId)) tab.view.webContents.send(channel, payload);
  }

  private state(window: BrowserWindow): unknown {
    const state = this.windows.get(window);
    const activity = this.host.activity.connections();
    return { tabs: (state?.tabs ?? []).map((tab) => {
      const item = activity.find((entry) => entry.meta.id === tab.meta.id);
      const snap = item?.status;
      const connState = this.host.connectionState(tab.meta.id);
      const status = tab.loadError || (item && snap?.disconnected) ? "error" : snap?.waitingCount ? "waiting" : snap?.errorCount ? "error"
        : item?.justDone ? "done" : snap?.runningCount ? "running" : snap?.unreadCount ? "done"
        : connState === "connected" ? "connected" : connState;
      return { id: tab.view.webContents.id, name: tab.meta.name, kind: tab.meta.kind, active: state?.active === tab, status, color: tabColors[status], label: tab.loadError ?? labels[status] };
    }) };
  }

  broadcast(): void {
    for (const window of this.windows.keys()) if (!window.isDestroyed()) window.webContents.send("workspace:state-changed", this.state(window));
  }
}
