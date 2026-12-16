import type { DesktopUpdateProgress, DesktopUpdateState } from "./types.js";

export interface DesktopUpdateInfo {
  version?: string;
  releaseName?: string | null;
  releaseDate?: string;
  releaseNotes?: string | Array<{ version?: string; note?: string | null }>;
}

export type DesktopUpdaterEvent =
  | "update-available"
  | "update-not-available"
  | "download-progress"
  | "update-downloaded"
  | "error";

export interface DesktopUpdaterAdapter {
  autoDownload: boolean;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(): void;
  on(event: DesktopUpdaterEvent, listener: (payload?: unknown) => void): unknown;
}

export interface DesktopUpdaterDialog {
  showMessageBox(options: { title: string; message: string; detail?: string; buttons: string[]; defaultId?: number; cancelId?: number; type?: "info" | "warning" | "error" }): Promise<{ response: number }>;
  showErrorBox(title: string, message: string): void;
}

export interface DesktopUpdaterOptions {
  isPackaged: boolean;
  currentVersion?: string;
  releasesUrl?: string;
  openExternal?: (url: string) => void | Promise<void>;
  updater: DesktopUpdaterAdapter;
  dialog: DesktopUpdaterDialog;
  hasRendererUi?: () => boolean;
  onOpenUi?: () => void;
  onStateChange?: (state: DesktopUpdateState) => void;
  onBeforeInstall?: () => void;
  logError?: (message: string, error: unknown) => void;
}

const DEFAULT_RELEASES_URL = "https://github.com/Na-Feng/tomia/releases";

export class DesktopUpdateController {
  private initialized = false;
  private interactiveCheck = false;
  private interactiveErrorShown = false;
  private state: DesktopUpdateState;

  constructor(private readonly options: DesktopUpdaterOptions) {
    this.state = {
      phase: options.isPackaged ? "idle" : "unsupported",
      isPackaged: options.isPackaged,
      currentVersion: options.currentVersion ?? "0.0.3",
      releasesUrl: options.releasesUrl ?? DEFAULT_RELEASES_URL,
    };
  }

  getState(): DesktopUpdateState {
    return {
      ...this.state,
      ...(this.state.progress ? { progress: { ...this.state.progress } } : {}),
    };
  }

  initialize(): boolean {
    if (this.initialized) return this.options.isPackaged;
    if (!this.options.isPackaged) {
      this.setState({ phase: "unsupported", error: undefined, progress: undefined });
      return false;
    }
    this.initialized = true;
    const { updater } = this.options;
    updater.autoDownload = false;
    updater.on("update-available", (payload) => { void this.onUpdateAvailable(asUpdateInfo(payload)); });
    updater.on("update-not-available", (payload) => { void this.onUpdateNotAvailable(asUpdateInfo(payload)); });
    updater.on("download-progress", (payload) => this.onDownloadProgress(payload));
    updater.on("update-downloaded", (payload) => { void this.onUpdateDownloaded(asUpdateInfo(payload)); });
    updater.on("error", (error) => this.handleError(error));
    this.setState({ phase: "checking", error: undefined });
    void updater.checkForUpdates().catch((error) => {
      this.log("Background update check failed", error);
      if (this.state.phase === "checking") {
        this.setState({ phase: "error", error: errorMessage(error), checkedAt: new Date().toISOString() });
      }
    });
    return true;
  }

  async checkForUpdates(options: { interactive?: boolean } = {}): Promise<DesktopUpdateState> {
    const interactive = options.interactive === true;
    const rendererUi = this.usesRendererUi();
    if (interactive && rendererUi) this.options.onOpenUi?.();
    if (!this.options.isPackaged) {
      this.setState({ phase: "unsupported", error: undefined, progress: undefined, checkedAt: new Date().toISOString() });
      if (interactive && !rendererUi) await this.showUnsupportedDialog();
      return this.getState();
    }
    if (this.state.phase === "downloading" || this.state.phase === "downloaded") {
      return this.getState();
    }
    this.initialize();
    this.interactiveCheck = interactive;
    this.interactiveErrorShown = false;
    this.setState({ phase: "checking", error: undefined });
    try {
      await this.options.updater.checkForUpdates();
    } catch (error) {
      const msg = errorMessage(error);
      this.setState({ phase: "error", error: msg, checkedAt: new Date().toISOString() });
      if (interactive && !rendererUi && !this.interactiveErrorShown) {
        this.interactiveErrorShown = true;
        await this.reportCheckError(error);
      }
    } finally {
      this.interactiveCheck = false;
    }
    return this.getState();
  }

  async checkForUpdatesInteractive(): Promise<void> {
    await this.checkForUpdates({ interactive: true });
  }

  async downloadUpdate(): Promise<DesktopUpdateState> {
    if (!this.options.isPackaged) {
      this.setState({ phase: "unsupported", error: undefined, progress: undefined });
      return this.getState();
    }
    if (this.state.phase === "downloading" || this.state.phase === "downloaded") {
      return this.getState();
    }
    this.initialize();
    this.setState({
      phase: "downloading",
      error: undefined,
      progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
    });
    try {
      await this.options.updater.downloadUpdate();
    } catch (error) {
      this.log("Desktop update download failed", error);
      this.setState({ phase: "error", error: errorMessage(error), progress: undefined });
      if (!this.usesRendererUi()) await this.reportDownloadError(error);
    }
    return this.getState();
  }

  installUpdate(): boolean {
    if (!this.options.isPackaged || this.state.phase !== "downloaded") return false;
    this.options.onBeforeInstall?.();
    this.options.updater.quitAndInstall();
    return true;
  }

  private usesRendererUi(): boolean {
    return Boolean(this.options.hasRendererUi?.());
  }

  private setState(patch: Partial<DesktopUpdateState>): void {
    this.state = { ...this.state, ...patch };
    this.options.onStateChange?.(this.getState());
  }

  private async onUpdateAvailable(info?: DesktopUpdateInfo): Promise<void> {
    const notes = extractReleaseNotes(info?.releaseNotes);
    this.setState({
      phase: "available",
      ...(info?.version ? { latestVersion: info.version } : {}),
      ...(typeof info?.releaseName === "string" && info.releaseName.trim() ? { releaseName: info.releaseName.trim() } : {}),
      ...(notes ? { releaseNotes: notes } : {}),
      ...(typeof info?.releaseDate === "string" && info.releaseDate ? { releaseDate: info.releaseDate } : {}),
      progress: undefined,
      error: undefined,
      checkedAt: new Date().toISOString(),
    });
    if (!this.usesRendererUi()) await this.offerDownloadDialog(info);
  }

  private async onUpdateNotAvailable(info?: DesktopUpdateInfo): Promise<void> {
    this.setState({
      phase: "up-to-date",
      ...(info?.version ? { latestVersion: info.version } : {}),
      progress: undefined,
      error: undefined,
      checkedAt: new Date().toISOString(),
    });
    if (this.interactiveCheck && !this.usesRendererUi()) {
      const version = this.options.currentVersion ? ` v${this.options.currentVersion}` : "";
      await this.options.dialog.showMessageBox({
        type: "info",
        title: "检查更新",
        message: "当前已是最新版本",
        detail: `Tomia${version} 已是最新正式版本。`,
        buttons: ["知道了"],
        defaultId: 0,
        cancelId: 0,
      });
    }
  }

  private onDownloadProgress(payload: unknown): void {
    const progress = asProgress(payload);
    if (!progress) return;
    this.setState({ phase: "downloading", progress, error: undefined });
  }

  private async onUpdateDownloaded(info?: DesktopUpdateInfo): Promise<void> {
    const notes = extractReleaseNotes(info?.releaseNotes);
    this.setState({
      phase: "downloaded",
      ...(info?.version ? { latestVersion: info.version } : {}),
      ...(typeof info?.releaseName === "string" && info.releaseName.trim() ? { releaseName: info.releaseName.trim() } : {}),
      ...(notes ? { releaseNotes: notes } : {}),
      progress: {
        percent: 100,
        transferred: this.state.progress?.total ?? this.state.progress?.transferred ?? 0,
        total: this.state.progress?.total ?? 0,
        bytesPerSecond: 0,
      },
      error: undefined,
    });
    if (!this.usesRendererUi()) await this.offerInstallDialog(info);
  }

  private async showUnsupportedDialog(): Promise<void> {
    const canOpen = Boolean(this.options.releasesUrl && this.options.openExternal);
    const choice = await this.options.dialog.showMessageBox({
      type: "info",
      title: "检查更新",
      message: "仅正式打包版支持应用内自动更新",
      detail: "当前从源码开发模式运行，可前往 GitHub Releases 查看最新版本。",
      buttons: canOpen ? ["前往发布页", "知道了"] : ["知道了"],
      defaultId: 0,
      cancelId: canOpen ? 1 : 0,
    });
    if (canOpen && choice.response === 0 && this.options.releasesUrl) {
      await this.options.openExternal?.(this.options.releasesUrl);
    }
  }

  private async offerDownloadDialog(info?: DesktopUpdateInfo): Promise<void> {
    const canOpen = Boolean(this.options.releasesUrl && this.options.openExternal);
    const versionLabel = info?.version ? ` v${info.version}` : "";
    const notes = extractReleaseNotes(info?.releaseNotes, 260);
    const detail = [
      this.options.currentVersion ? `当前版本：v${this.options.currentVersion}` : "",
      "是否立即下载更新？下载完成后会提示重启安装。",
      notes ? `\n更新摘要：\n${notes}` : "",
    ].filter(Boolean).join("\n");
    const choice = await this.options.dialog.showMessageBox({
      type: "info",
      title: "发现新版本",
      message: `Tomia${versionLabel} 有新版本可用`,
      detail,
      buttons: canOpen ? ["立即下载", "前往发布页", "稍后"] : ["立即下载", "稍后"],
      defaultId: 0,
      cancelId: canOpen ? 2 : 1,
    });
    if (canOpen && choice.response === 1 && this.options.releasesUrl) {
      await this.options.openExternal?.(this.options.releasesUrl);
      return;
    }
    if (choice.response !== 0) return;
    await this.downloadUpdate();
  }

  private async offerInstallDialog(info?: DesktopUpdateInfo): Promise<void> {
    const versionLabel = info?.version ? ` v${info.version}` : "";
    const choice = await this.options.dialog.showMessageBox({
      type: "info",
      title: "更新已就绪",
      message: `Tomia${versionLabel} 更新已下载完成`,
      detail: "立即重启并安装新版本？",
      buttons: ["立即重启安装", "稍后"],
      defaultId: 0,
      cancelId: 1,
    });
    if (choice.response === 0) this.installUpdate();
  }

  private handleError(error: unknown): void {
    this.log("Desktop update error", error);
    this.setState({ phase: "error", error: errorMessage(error), progress: undefined, checkedAt: new Date().toISOString() });
    if (this.interactiveCheck && !this.usesRendererUi() && !this.interactiveErrorShown) {
      this.interactiveErrorShown = true;
      void this.reportCheckError(error);
    }
  }

  private async reportCheckError(error: unknown): Promise<void> {
    const message = errorMessage(error);
    if (this.options.releasesUrl && this.options.openExternal) {
      const choice = await this.options.dialog.showMessageBox({
        type: "error",
        title: "检查更新失败",
        message: "无法获取更新信息",
        detail: `${message}\n\n你也可以直接前往 GitHub Releases 页面手动下载最新版本。`,
        buttons: ["前往发布页", "关闭"],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice.response === 0) await this.options.openExternal(this.options.releasesUrl);
      return;
    }
    this.options.dialog.showErrorBox("检查更新失败", message);
  }

  private async reportDownloadError(error: unknown): Promise<void> {
    const message = errorMessage(error);
    if (this.options.releasesUrl && this.options.openExternal) {
      const choice = await this.options.dialog.showMessageBox({
        type: "error",
        title: "下载更新失败",
        message: "应用内下载更新失败",
        detail: `${message}\n\n若当前为未签名安装包，可前往 GitHub Releases 手动下载安装。`,
        buttons: ["前往发布页", "关闭"],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice.response === 0) await this.options.openExternal(this.options.releasesUrl);
      return;
    }
    this.options.dialog.showErrorBox("下载更新失败", message);
  }

  private log(message: string, error: unknown): void {
    if (this.options.logError) this.options.logError(message, error);
    else console.error(message, error);
  }
}

function asUpdateInfo(payload: unknown): DesktopUpdateInfo | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  return payload as DesktopUpdateInfo;
}

function asProgress(payload: unknown): DesktopUpdateProgress | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const rec = payload as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    percent: Math.min(100, Math.max(0, num(rec.percent))),
    transferred: num(rec.transferred),
    total: num(rec.total),
    bytesPerSecond: num(rec.bytesPerSecond),
  };
}

function extractReleaseNotes(raw: DesktopUpdateInfo["releaseNotes"], maxLen = 4000): string | undefined {
  let text = "";
  if (typeof raw === "string") text = raw;
  else if (Array.isArray(raw)) text = raw.map((item) => item.note ?? "").filter(Boolean).join("\n\n");
  const stripped = text.replace(/\r\n/g, "\n").replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n").replace(/<[^>]+>/g, "").replace(/\n{3,}/g, "\n\n").trim();
  if (!stripped) return undefined;
  return stripped.length > maxLen ? `${stripped.slice(0, maxLen - 3).trimEnd()}...` : stripped;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
