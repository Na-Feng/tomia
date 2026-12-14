export interface DesktopUpdateInfo {
  version?: string;
  releaseNotes?: string | Array<{ version?: string; note?: string | null }>;
}

export interface DesktopUpdaterAdapter {
  autoDownload: boolean;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(): void;
  on(event: "update-available" | "update-not-available" | "update-downloaded" | "error", listener: (payload?: unknown) => void): unknown;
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
  logError?: (message: string, error: unknown) => void;
}

export class DesktopUpdateController {
  private initialized = false;
  private interactiveCheck = false;
  private interactiveErrorShown = false;

  constructor(private readonly options: DesktopUpdaterOptions) {}

  initialize(): boolean {
    if (this.initialized) return this.options.isPackaged;
    if (!this.options.isPackaged) return false;
    this.initialized = true;
    const { updater } = this.options;
    updater.autoDownload = false;
    updater.on("update-available", (payload) => { void this.offerDownload(asUpdateInfo(payload)); });
    updater.on("update-not-available", () => { void this.notifyUpToDate(); });
    updater.on("update-downloaded", (payload) => { void this.offerInstall(asUpdateInfo(payload)); });
    updater.on("error", (error) => this.handleError(error));
    void updater.checkForUpdates().catch((error) => this.log("Background update check failed", error));
    return true;
  }

  async checkForUpdatesInteractive(): Promise<void> {
    if (!this.options.isPackaged) {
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
      return;
    }
    this.initialize();
    this.interactiveCheck = true;
    this.interactiveErrorShown = false;
    try {
      await this.options.updater.checkForUpdates();
    } catch (error) {
      if (!this.interactiveErrorShown) {
        await this.reportCheckError(error);
      }
    } finally {
      this.interactiveCheck = false;
    }
  }

  private async notifyUpToDate(): Promise<void> {
    if (!this.interactiveCheck) return;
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

  private async offerDownload(info?: DesktopUpdateInfo): Promise<void> {
    const canOpen = Boolean(this.options.releasesUrl && this.options.openExternal);
    const versionLabel = info?.version ? ` v${info.version}` : "";
    const notes = extractReleaseNotes(info?.releaseNotes);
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
    try {
      await this.options.updater.downloadUpdate();
    } catch (error) {
      await this.reportDownloadError(error);
    }
  }

  private async offerInstall(info?: DesktopUpdateInfo): Promise<void> {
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
    if (choice.response === 0) this.options.updater.quitAndInstall();
  }

  private handleError(error: unknown): void {
    this.log("Desktop update error", error);
    if (this.interactiveCheck) {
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

function extractReleaseNotes(raw: DesktopUpdateInfo["releaseNotes"]): string | undefined {
  let text = "";
  if (typeof raw === "string") text = raw;
  else if (Array.isArray(raw)) text = raw.map((item) => item.note ?? "").filter(Boolean).join("\n");
  const stripped = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (!stripped) return undefined;
  return stripped.length > 260 ? `${stripped.slice(0, 257).trimEnd()}...` : stripped;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
