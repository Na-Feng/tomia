import { app, BrowserWindow, dialog, shell, type WebContents } from "electron";
import { mkdirSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { resolve } from "node:path";
import { appendDesktopLog } from "./desktop-log.js";
import { buildDesktopFeedbackUrl, collectDesktopDiagnosticFiles, createZipArchive, RendererErrorLimiter } from "./diagnostics.js";
import type {
  ConnectionStatus, DaemonReadyInfo, DesktopDiagnosticsMeta, DesktopExportDiagnosticsInput,
  DesktopExportDiagnosticsResult, DesktopRendererErrorPayload, WindowConnectionMeta,
} from "./types.js";

export interface DesktopDiagnosticsHost {
  repoUrl: string;
  getConnectionForSender: (sender: WebContents) => WindowConnectionMeta | undefined;
  getLocalMeta: () => WindowConnectionMeta;
  getDaemonInfo: () => DaemonReadyInfo | undefined;
  getLocalDataDir: () => string | undefined;
  getLocalDaemonState: () => ConnectionStatus;
  isQuitting: () => boolean;
  openExternal: (url: string) => void;
}

export class DesktopDiagnosticsController {
  private readonly limiter = new RendererErrorLimiter();

  constructor(private readonly host: DesktopDiagnosticsHost) {}

  logsDir(): string {
    return resolve(app.getPath("userData"), "logs");
  }

  writeLog(event: string, fields: Record<string, unknown> = {}): void {
    try {
      appendDesktopLog(resolve(this.logsDir(), "desktop.jsonl"), event, fields);
    } catch { /* desktop diagnostics are best-effort */ }
  }

  async openLogsDir(): Promise<boolean> {
    const dir = this.logsDir();
    mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) {
      this.writeLog("desktop.open_logs_dir.failed", { error: err });
      return false;
    }
    return true;
  }

  async exportBundle(sender?: WebContents, input?: DesktopExportDiagnosticsInput): Promise<DesktopExportDiagnosticsResult> {
    const meta = sender ? this.host.getConnectionForSender(sender) : this.host.getLocalMeta();
    const parent = sender ? BrowserWindow.fromWebContents(sender) ?? undefined : undefined;
    const daemonBundleFiles = input?.daemonFiles && input.daemonFiles.length > 0
      ? input.daemonFiles
      : await this.fetchLocalDaemonBundle();
    const collected = collectDesktopDiagnosticFiles({
      desktopLogsDir: this.logsDir(),
      localDaemonDataDir: this.host.getLocalDataDir() ?? this.host.getDaemonInfo()?.data_dir ?? resolve(app.getPath("userData"), "runtime"),
      appVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      connectionKind: meta?.kind ?? "local",
      daemonState: this.host.getLocalDaemonState(),
      daemonBundleFiles,
      clientErrors: input?.clientErrors,
    });
    const defaultPath = resolve(app.getPath("downloads"), collected.filename);
    const saveOpts = { title: "导出 Tomia 脱敏诊断包", defaultPath, filters: [{ name: "ZIP 诊断包", extensions: ["zip"] }] };
    const picked = parent ? await dialog.showSaveDialog(parent, saveOpts) : await dialog.showSaveDialog(saveOpts);
    if (picked.canceled || !picked.filePath) return { saved: false };
    const zip = createZipArchive(collected.files);
    writeFileSync(picked.filePath, zip, { mode: 0o600 });
    shell.showItemInFolder(picked.filePath);
    this.writeLog("desktop.diagnostics.exported", { file_count: collected.files.length, bytes: zip.length });
    return { saved: true, path: picked.filePath, fileCount: collected.files.length };
  }

  openFeedbackIssue(errorTitle?: string, errorSummary?: string, sender?: WebContents): void {
    const meta = sender ? this.host.getConnectionForSender(sender) : this.host.getLocalMeta();
    this.host.openExternal(buildDesktopFeedbackUrl({
      repoUrl: this.host.repoUrl,
      appVersion: app.getVersion(),
      connectionKind: meta?.kind ?? "local",
      errorTitle,
      errorSummary,
    }));
  }

  getMeta(sender: WebContents): DesktopDiagnosticsMeta {
    const meta = this.host.getConnectionForSender(sender);
    return {
      appVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
      osRelease: release(),
      electronVersion: process.versions.electron ?? "",
      nodeVersion: process.versions.node ?? process.version,
      connectionKind: meta?.kind ?? "local",
      desktopLogsDir: this.logsDir(),
    };
  }

  recordRendererError(sender: WebContents, payload: DesktopRendererErrorPayload): boolean {
    const message = payload.message.slice(0, 2000);
    if (!this.limiter.allow(`${payload.source}:${message}`)) return false;
    const meta = this.host.getConnectionForSender(sender);
    this.writeLog("renderer.error", {
      source: payload.source,
      message,
      ...(payload.errorId ? { error_id: payload.errorId.slice(0, 64) } : {}),
      ...(payload.label ? { label: payload.label.slice(0, 120) } : {}),
      ...(payload.route ? { route: payload.route.slice(0, 200) } : {}),
      ...(payload.stack ? { stack: payload.stack.slice(0, 4000) } : {}),
      ...(meta ? { connection_kind: meta.kind } : {}),
    });
    return true;
  }

  attachWindow(window: BrowserWindow, label: string, recoverable = false): void {
    this.attachContents(window.webContents, label);
    if (!recoverable) return;
    window.webContents.on("render-process-gone", (_event, details) => {
      if (this.host.isQuitting() || details.reason === "clean-exit" || window.isDestroyed()) return;
      void dialog.showMessageBox(window, {
        type: "error", title: "Tomia 界面进程异常退出", message: `工作台渲染进程已终止（${details.reason}）`,
        detail: "你可以重新加载窗口，或导出脱敏诊断包用于定位问题。", buttons: ["重新加载", "导出诊断包…", "关闭"], defaultId: 0, cancelId: 2,
      }).then((choice) => {
        if (choice.response === 0 && !window.isDestroyed()) window.webContents.reload();
        else if (choice.response === 1) void this.exportBundle(window.webContents);
      });
    });
  }

  attachContents(contents: WebContents, label: string): void {
    contents.on("preload-error", (_event, preloadPath, error) => {
      this.writeLog("renderer.preload_error", { window: label, preload_path: preloadPath, error: error.message, stack: error.stack });
    });
    contents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (errorCode === -3) return;
      this.writeLog("renderer.did_fail_load", { window: label, code: errorCode, description: errorDescription, url: validatedURL, main_frame: isMainFrame });
    });
    contents.on("console-message", (details) => {
      if (details.level !== "error") return;
      const msg = details.message.slice(0, 2000);
      if (!this.limiter.allow(`console:${details.sourceId}:${msg}`)) return;
      this.writeLog("renderer.console_error", { window: label, source: details.sourceId, line: details.lineNumber, message: msg });
    });
    contents.on("render-process-gone", (_event, details) => {
      this.writeLog("renderer.process_gone", { window: label, reason: details.reason, exit_code: details.exitCode });
    });
  }

  async reportErrorDialog(title: string, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`DESKTOP_ERROR ${title}: ${message}\n`);
    this.writeLog("desktop.error_box", {
      title,
      message,
      ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
    });
    if (!app.isReady()) {
      dialog.showErrorBox(title, message);
      return;
    }
    const choice = await dialog.showMessageBox({
      type: "error",
      title,
      message: title,
      detail: message,
      buttons: ["导出诊断包…", "打开日志目录", "反馈问题", "关闭"],
      defaultId: 3,
      cancelId: 3,
    });
    if (choice.response === 0) await this.exportBundle().catch(() => undefined);
    else if (choice.response === 1) await this.openLogsDir().catch(() => undefined);
    else if (choice.response === 2) this.openFeedbackIssue(title, message);
  }

  private async fetchLocalDaemonBundle(): Promise<Array<{ name: string; content: string }> | undefined> {
    const info = this.host.getDaemonInfo();
    if (!info) return undefined;
    try {
      const res = await fetch(`http://127.0.0.1:${info.port}/api/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tomia-token": info.token },
        body: JSON.stringify({ jsonrpc: "2.0", id: "desktop-diag", method: "diagnostics.bundle", params: { include_doctor: true } }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return undefined;
      const payload = await res.json() as { result?: { files?: Array<{ name: string; content: string }> } };
      return Array.isArray(payload.result?.files) ? payload.result.files : undefined;
    } catch {
      return undefined;
    }
  }
}
