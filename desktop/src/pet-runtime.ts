import { app, BrowserWindow, ipcMain, Menu, nativeTheme, screen, type WebContents } from "electron";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { renderPetPage, type PetSpriteManifest } from "./pet-page.js";
import type { ConnectionActivityStore } from "./connection-activity.js";
import type { WindowConnectionMeta } from "./types.js";
import {
  DEFAULT_PET_PREF, defaultPetPosition, derivePetViewState, parsePetPref,
  PET_WINDOW_HEIGHT, PET_WINDOW_WIDTH, resolvePetPosition, sanitizePetStatus,
  snapPetPosition, type PetPref, type PetViewState,
} from "./pet-state.js";

export interface PetRuntimeHost {
  activity: ConnectionActivityStore;
  connectionForSender(sender: WebContents): WindowConnectionMeta | undefined;
  focusSource(sourceId?: number, threadId?: string): void;
  onStatusChanged(): void;
  getDaemonFlags(): { restarting: boolean; disconnected: boolean };
  onPrefChanged?: () => void;
}

function findPetFile(filename: string): string | undefined {
  const candidates = [
    resolve(process.resourcesPath, filename),
    resolve(app.getAppPath(), "build", filename),
    resolve(process.cwd(), "desktop", "build", filename),
    resolve(process.cwd(), "build", filename),
  ];
  return candidates.find((path) => existsSync(path));
}

function findPetWebp(name: string): string | undefined {
  return findPetFile(`${name}.webp`);
}

function toDataUrl(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  try {
    return `data:image/webp;base64,${readFileSync(filePath).toString("base64")}`;
  } catch {
    return undefined;
  }
}

function loadPetSpriteSheet(): { url: string; manifest: PetSpriteManifest } | undefined {
  const manifestPath = findPetFile("pet-manifest.json");
  if (!manifestPath) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PetSpriteManifest;
    const sheetPath = findPetFile(manifest.image || "pet-spritesheet.webp");
    const url = toDataUrl(sheetPath);
    if (!url || !manifest.columns || !manifest.rows || !manifest.cellWidth || !manifest.cellHeight) return undefined;
    return { url, manifest };
  } catch {
    return undefined;
  }
}

export class DesktopPetController {
  private pref: PetPref = { ...DEFAULT_PET_PREF };
  private window: BrowserWindow | undefined;
  private seq = 0;
  private doneTimer: NodeJS.Timeout | undefined;
  private lookTimer: NodeJS.Timeout | undefined;
  private lastLookAngle: number | null = null;
  private lastCursorX: number | null = null;
  private lastCursorY: number | null = null;
  private lookDeadzonePx = 64;
  private lookAngles = 16;
  private registered = false;

  constructor(private readonly host: PetRuntimeHost) {}

  private prefPath(): string {
    return resolve(app.getPath("userData"), "pet-pref.json");
  }

  private loadPref(): void {
    try {
      this.pref = parsePetPref(JSON.parse(readFileSync(this.prefPath(), "utf8")));
    } catch {
      this.pref = { ...DEFAULT_PET_PREF };
    }
  }

  private savePref(): void {
    try {
      const target = this.prefPath();
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(this.pref, null, 2)}\n`, "utf8");
    } catch { /* ignore */ }
  }

  public isEnabled(): boolean {
    return this.pref.enabled;
  }

  public getPref(): PetPref {
    return { ...this.pref };
  }

  public registerIpc(): void {
    if (this.registered) return;
    this.registered = true;
    this.loadPref();

    ipcMain.handle("desktop:pet-get-pref", () => this.getPref());
    ipcMain.handle("desktop:pet-set-enabled", (event, enabled) => {
      if (this.host.connectionForSender(event.sender)?.kind !== "local") return this.getPref();
      this.setEnabled(enabled === true);
      return this.getPref();
    });
    ipcMain.handle("desktop:pet-set-quiet", (event, quiet) => {
      if (this.host.connectionForSender(event.sender)?.kind !== "local") return this.getPref();
      this.pref.quiet = quiet === true;
      this.savePref();
      this.pushState();
      return this.getPref();
    });
    ipcMain.handle("desktop:pet-reset-position", (event) => {
      if (this.host.connectionForSender(event.sender)?.kind !== "local") return this.getPref();
      this.resetPosition();
      return this.getPref();
    });
    ipcMain.on("desktop:pet-status", (event, raw) => {
      const meta = this.host.connectionForSender(event.sender);
      if (!meta || event.senderFrame !== event.sender.mainFrame) return;
      const next = sanitizePetStatus(raw);
      if (!next) return;
      this.host.activity.report(event.sender.id, meta, next);
      this.pushState();
      this.host.onStatusChanged();
    });

    ipcMain.handle("pet:state", (event) => {
      if (!this.isPetSender(event.sender)) return null;
      return this.buildState();
    });
    ipcMain.handle("pet:focus-target", (event, threadId, sourceId) => {
      if (!this.isPetSender(event.sender)) return false;
      this.host.focusSource(typeof sourceId === "number" ? sourceId : this.host.activity.aggregate().selected?.sourceId, typeof threadId === "string" && threadId ? threadId : undefined);
      return true;
    });
    ipcMain.on("pet:move-by", (event, dx, dy) => {
      if (!this.isPetSender(event.sender) || !this.window || this.window.isDestroyed()) return;
      if (typeof dx !== "number" || typeof dy !== "number" || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
      const [x, y] = this.window.getPosition();
      this.window.setPosition(Math.round((x ?? 0) + dx), Math.round((y ?? 0) + dy), false);
    });
    ipcMain.on("pet:drag-end", (event) => {
      if (!this.isPetSender(event.sender) || !this.window || this.window.isDestroyed()) return;
      const bounds = this.window.getBounds();
      const display = screen.getDisplayNearestPoint({ x: bounds.x + Math.round(bounds.width / 2), y: bounds.y + Math.round(bounds.height / 2) });
      const snapped = snapPetPosition({ x: bounds.x, y: bounds.y }, display.workArea);
      this.window.setPosition(snapped.x, snapped.y, true);
      this.pref.x = snapped.x;
      this.pref.y = snapped.y;
      this.savePref();
    });
    ipcMain.on("pet:context-menu", (event) => {
      if (!this.isPetSender(event.sender) || !this.window || this.window.isDestroyed()) return;
      Menu.buildFromTemplate([
        { label: "打开工作台", click: () => this.host.focusSource(this.host.activity.aggregate().selected?.sourceId) },
        { label: this.pref.quiet ? "恢复气泡提醒" : "静音气泡提醒", click: () => { this.pref.quiet = !this.pref.quiet; this.savePref(); this.pushState(); } },
        { label: "始终置顶", type: "checkbox", checked: this.pref.alwaysOnTop, click: () => { this.pref.alwaysOnTop = !this.pref.alwaysOnTop; this.window?.setAlwaysOnTop(this.pref.alwaysOnTop); this.savePref(); } },
        { label: "重置到右下角", click: () => this.resetPosition() },
        { type: "separator" },
        { label: "隐藏桌面宠物", click: () => this.setEnabled(false) },
      ]).popup({ window: this.window });
    });

    if (this.pref.enabled) this.ensureWindow();
  }

  private isPetSender(sender: WebContents): boolean {
    return Boolean(this.window && !this.window.isDestroyed() && sender === this.window.webContents);
  }

  private buildState(): PetViewState {
    const { status, selected } = this.host.activity.aggregate();
    const flags = this.host.getDaemonFlags();
    const useLocalFlags = !selected || selected.meta.kind === "local";
    const state = derivePetViewState(
      { ...status, ...(useLocalFlags ? { restarting: flags.restarting, disconnected: flags.disconnected || status.disconnected } : {}) },
      { resolvedTheme: nativeTheme.shouldUseDarkColors ? "dark" : "light", quiet: this.pref.quiet, seq: ++this.seq, justDone: selected?.justDone },
    );
    if (selected) {
      state.targetSourceId = selected.sourceId;
      if (selected.meta.kind !== "local" && state.bubbleTitle) state.bubbleTitle = `${selected.meta.name} · ${state.bubbleTitle}`;
    }
    return state;
  }

  public pushState(): void {
    if (this.doneTimer) { clearTimeout(this.doneTimer); this.doneTimer = undefined; }
    const expiry = this.host.activity.nextExpiry();
    if (expiry) this.doneTimer = setTimeout(() => { this.pushState(); this.host.onStatusChanged(); }, Math.max(1, expiry - Date.now()));
    if (!this.window || this.window.isDestroyed()) return;
    this.window.webContents.send("pet:state-changed", this.buildState());
  }

  public setEnabled(enabled: boolean): void {
    this.pref.enabled = enabled;
    this.savePref();
    if (enabled) this.ensureWindow();
    else this.destroy();
    this.host.onPrefChanged?.();
  }

  public resetPosition(): void {
    const pos = defaultPetPosition(screen.getPrimaryDisplay().workArea);
    this.pref.x = pos.x;
    this.pref.y = pos.y;
    this.savePref();
    if (this.window && !this.window.isDestroyed()) this.window.setPosition(pos.x, pos.y, true);
  }

  private ensureWindow(): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.showInactive();
      this.pushState();
      return;
    }
    const areas = screen.getAllDisplays().map((d) => d.workArea);
    const pos = resolvePetPosition(this.pref, areas, screen.getPrimaryDisplay().workArea);
    const win = new BrowserWindow({
      x: pos.x,
      y: pos.y,
      width: PET_WINDOW_WIDTH,
      height: PET_WINDOW_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: this.pref.alwaysOnTop,
      focusable: false,
      backgroundColor: "#00000000",
      webPreferences: {
        preload: resolve(import.meta.dirname, "pet-preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    if (process.platform === "darwin") win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.once("ready-to-show", () => {
      if (!win.isDestroyed() && this.pref.enabled) win.showInactive();
    });
    win.webContents.once("did-finish-load", () => this.pushState());
    win.on("closed", () => { this.window = undefined; });
    const spriteSheet = loadPetSpriteSheet();
    if (spriteSheet?.manifest.look) {
      this.lookAngles = spriteSheet.manifest.look.angles || 16;
      this.lookDeadzonePx = spriteSheet.manifest.look.deadzonePx ?? 64;
    }
    const html = renderPetPage({
      spriteSheet,
      idleUrl: toDataUrl(findPetWebp("pet-idle")),
      typingUrl: toDataUrl(findPetWebp("pet-working")),
      waitingUrl: toDataUrl(findPetWebp("pet-waiting")),
      doneUrl: toDataUrl(findPetWebp("pet-done")),
      errorUrl: toDataUrl(findPetWebp("pet-error")),
      offlineUrl: toDataUrl(findPetWebp("pet-offline")),
    });
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    this.window = win;
    if (spriteSheet?.manifest.look) this.startLookTracking();
  }

  private startLookTracking(): void {
    this.stopLookTracking();
    this.lastLookAngle = null;
    this.lastCursorX = null;
    this.lastCursorY = null;
    this.lookTimer = setInterval(() => {
      if (!this.window || this.window.isDestroyed() || !this.window.isVisible()) return;
      const cursor = screen.getCursorScreenPoint();
      if (cursor.x === this.lastCursorX && cursor.y === this.lastCursorY) return;
      this.lastCursorX = cursor.x;
      this.lastCursorY = cursor.y;
      const bounds = this.window.getBounds();
      const cx = bounds.x + bounds.width / 2;
      const cy = bounds.y + bounds.height - 56;
      const dx = cursor.x - cx;
      const dy = cursor.y - cy;
      const dist = Math.hypot(dx, dy);
      let nextAngle: number | null = null;
      if (dist >= this.lookDeadzonePx) {
        const deg = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
        const step = 360 / this.lookAngles;
        const candidate = Math.round(deg / step) % this.lookAngles;
        if (this.lastLookAngle !== null && candidate !== this.lastLookAngle) {
          const prevCenter = this.lastLookAngle * step;
          let diff = Math.abs(deg - prevCenter);
          if (diff > 180) diff = 360 - diff;
          nextAngle = diff > step * 0.62 ? candidate : this.lastLookAngle;
        } else {
          nextAngle = candidate;
        }
      }
      if (nextAngle !== this.lastLookAngle) {
        this.lastLookAngle = nextAngle;
        this.window.webContents.send("pet:look-angle", nextAngle);
      }
    }, 33);
  }

  private stopLookTracking(): void {
    if (this.lookTimer) {
      clearInterval(this.lookTimer);
      this.lookTimer = undefined;
    }
    this.lastLookAngle = null;
    this.lastCursorX = null;
    this.lastCursorY = null;
  }

  public destroy(): void {
    this.stopLookTracking();
    if (this.doneTimer) {
      clearTimeout(this.doneTimer);
      this.doneTimer = undefined;
    }
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
    this.window = undefined;
  }
}
