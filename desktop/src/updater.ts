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
  autoInstallOnAppQuit?: boolean;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: DesktopUpdaterEvent, listener: (payload?: unknown) => void): unknown;
}

export interface DesktopUpdaterOptions {
  isPackaged: boolean;
  currentVersion?: string;
  releasesUrl?: string;
  updater: DesktopUpdaterAdapter;
  onOpenUi?: () => void;
  onStateChange?: (state: DesktopUpdateState) => void;
  onBeforeInstall?: () => void | Promise<void>;
  onAutoDownloadChange?: (enabled: boolean) => void;
  autoDownload?: boolean;
  initialDelayMs?: number;
  pollIntervalMs?: number;
  logError?: (message: string, error: unknown) => void;
}

const DEFAULT_RELEASES_URL = "https://github.com/Na-Feng/tomia/releases";
const DEFAULT_INITIAL_DELAY_MS = 5000;
const DEFAULT_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;

export class DesktopUpdateController {
  private initialized = false;
  private state: DesktopUpdateState;
  private initialTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private lastHandledError: unknown;

  constructor(private readonly options: DesktopUpdaterOptions) {
    this.state = {
      phase: options.isPackaged ? "idle" : "unsupported",
      isPackaged: options.isPackaged,
      currentVersion: options.currentVersion ?? "0.0.3",
      releasesUrl: options.releasesUrl ?? DEFAULT_RELEASES_URL,
      autoDownload: options.autoDownload ?? true,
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
    updater.autoInstallOnAppQuit = true;
    updater.on("update-available", (payload) => { void this.onUpdateAvailable(asUpdateInfo(payload)); });
    updater.on("update-not-available", (payload) => { void this.onUpdateNotAvailable(asUpdateInfo(payload)); });
    updater.on("download-progress", (payload) => this.onDownloadProgress(payload));
    updater.on("update-downloaded", (payload) => { void this.onUpdateDownloaded(asUpdateInfo(payload)); });
    updater.on("error", (error) => this.handleError(error));
    this.scheduleChecks();
    return true;
  }

  private scheduleChecks(): void {
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    const initialDelay = this.options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    const pollInterval = this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.initialTimer = setTimeout(() => { void this.checkForUpdates(); }, initialDelay);
    this.pollTimer = setInterval(() => { void this.checkForUpdates(); }, pollInterval);
    this.initialTimer.unref?.();
    this.pollTimer.unref?.();
  }

  dispose(): void {
    if (this.initialTimer) { clearTimeout(this.initialTimer); this.initialTimer = undefined; }
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = undefined; }
  }

  async checkForUpdates(options: { interactive?: boolean } = {}): Promise<DesktopUpdateState> {
    const interactive = options.interactive === true;
    if (interactive) this.options.onOpenUi?.();
    if (!this.options.isPackaged) {
      this.setState({ phase: "unsupported", error: undefined, progress: undefined, checkedAt: new Date().toISOString() });
      return this.getState();
    }
    if (!this.initialized) this.initialize();
    if (this.isBusyPhase()) return this.getState();
    this.lastHandledError = undefined;
    this.setState({ phase: "checking", error: undefined });
    try {
      await this.options.updater.checkForUpdates();
    } catch (error) {
      this.recordError("Desktop update check failed", error);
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
    if (this.state.phase === "downloading" || this.state.phase === "downloaded" || this.state.phase === "installing") {
      return this.getState();
    }
    if (!this.initialized) this.initialize();
    this.lastHandledError = undefined;
    this.setState({
      phase: "downloading",
      error: undefined,
      progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
    });
    try {
      await this.options.updater.downloadUpdate();
    } catch (error) {
      this.recordError("Desktop update download failed", error);
    }
    return this.getState();
  }

  async installUpdate(): Promise<boolean> {
    if (!this.options.isPackaged || this.state.phase !== "downloaded") return false;
    this.setState({ phase: "installing" });
    try {
      await this.options.onBeforeInstall?.();
    } catch (error) {
      this.log("Desktop update install aborted before quit", error);
      this.setState({ phase: "downloaded" });
      return false;
    }
    this.options.updater.quitAndInstall(false, true);
    return true;
  }

  setAutoDownload(enabled: boolean): DesktopUpdateState {
    this.state = { ...this.state, autoDownload: enabled };
    this.options.updater.autoDownload = false;
    this.options.onAutoDownloadChange?.(enabled);
    this.options.onStateChange?.(this.getState());
    return this.getState();
  }

  private isBusyPhase(): boolean {
    return this.state.phase === "checking"
      || this.state.phase === "downloading"
      || this.state.phase === "downloaded"
      || this.state.phase === "installing";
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
    if (this.state.autoDownload) await this.downloadUpdate();
  }

  private onUpdateNotAvailable(info?: DesktopUpdateInfo): void {
    this.setState({
      phase: "up-to-date",
      ...(info?.version ? { latestVersion: info.version } : {}),
      progress: undefined,
      error: undefined,
      checkedAt: new Date().toISOString(),
    });
  }

  private onDownloadProgress(payload: unknown): void {
    const progress = asProgress(payload);
    if (!progress) return;
    this.setState({ phase: "downloading", progress, error: undefined });
  }

  private onUpdateDownloaded(info?: DesktopUpdateInfo): void {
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
  }

  private handleError(error: unknown): void {
    this.recordError("Desktop update error", error);
  }

  private recordError(context: string, error: unknown): void {
    if (error !== undefined && error === this.lastHandledError && this.state.phase === "error") return;
    this.lastHandledError = error;
    this.log(context, error);
    this.setState({ phase: "error", error: formatUpdaterError(error), progress: undefined, checkedAt: new Date().toISOString() });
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

export function formatUpdaterError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const withoutHeaders = raw.replace(/\r?\nHeaders:\s*[\s\S]*$/i, "").trim();
  const url = /https?:\/\/[^\s"'<>)]+/i.exec(withoutHeaders)?.[0];
  const isNotFound = /\b404\b|ERR_UPDATER_CHANNEL_FILE_NOT_FOUND|Cannot download[\s\S]*status\s+404/i.test(withoutHeaders);
  if (isNotFound) {
    return url
      ? `更新文件不存在（HTTP 404）：${url}，请前往 GitHub Releases 手动下载。`
      : "未找到当前平台对应的更新文件（HTTP 404），请前往 GitHub Releases 手动下载。";
  }
  const cleaned = withoutHeaders
    .replace(/\r?\n*Please double check that your authentication token is correct\.[^\n]*/gi, "")
    .trim();
  return cleaned || raw;
}
