import { rpc } from "./api.js";
import { getDesktopBridge, type DesktopDiagnosticsMeta, type DesktopRendererErrorPayload } from "./desktop.js";
import { TOMIA_REPO_URL } from "./update.js";

export interface ClientErrorRecord {
  ts: string;
  errorId: string;
  source: DesktopRendererErrorPayload["source"];
  message: string;
  label?: string;
  route?: string;
  stack?: string;
}

const MAX_BUFFER = 50;
const WINDOW_MS = 10_000;
const MAX_PER_WINDOW = 20;
const DEDUPE_MS = 5_000;

const clientErrors: ClientErrorRecord[] = [];
const sentAt: number[] = [];
const recentSignatures = new Map<string, number>();
let globalHandlersInstalled = false;

function nextErrorId(): string {
  const rand = Math.random().toString(16).slice(2, 10).toUpperCase().padEnd(8, "0");
  return `ERR-${rand}`;
}

function shouldAcceptError(signature: string, now = Date.now()): boolean {
  const cutoff = now - WINDOW_MS;
  while (sentAt.length > 0 && sentAt[0]! < cutoff) sentAt.shift();
  for (const [key, at] of recentSignatures) if (now - at > DEDUPE_MS) recentSignatures.delete(key);
  const last = recentSignatures.get(signature);
  if (last !== undefined && now - last < DEDUPE_MS) return false;
  if (sentAt.length >= MAX_PER_WINDOW) return false;
  sentAt.push(now);
  recentSignatures.set(signature, now);
  return true;
}

export function getRecentClientErrors(): ClientErrorRecord[] {
  return [...clientErrors];
}

export function reportClientError(input: {
  source: DesktopRendererErrorPayload["source"];
  message: string;
  stack?: string;
  label?: string;
}): string {
  const message = input.message.trim().slice(0, 2000) || "Unknown frontend error";
  const errorId = nextErrorId();
  if (!shouldAcceptError(`${input.source}:${message}`)) return errorId;

  const route = typeof window !== "undefined" ? window.location.pathname.slice(0, 200) : undefined;
  const stack = input.stack?.slice(0, 4000);
  const label = input.label?.slice(0, 120);
  const record: ClientErrorRecord = {
    ts: new Date().toISOString(),
    errorId,
    source: input.source,
    message,
    ...(label ? { label } : {}),
    ...(route ? { route } : {}),
    ...(stack ? { stack } : {}),
  };
  clientErrors.unshift(record);
  if (clientErrors.length > MAX_BUFFER) clientErrors.length = MAX_BUFFER;

  const bridge = getDesktopBridge();
  if (bridge?.reportRendererError) {
    void bridge.reportRendererError({
      source: input.source,
      message,
      errorId,
      ...(label ? { label } : {}),
      ...(route ? { route } : {}),
      ...(stack ? { stack } : {}),
    }).catch(() => undefined);
  }
  void rpc("diagnostics.client_error", {
    source: input.source,
    message,
    error_id: errorId,
    ...(label ? { label } : {}),
    ...(route ? { route } : {}),
    ...(stack ? { stack } : {}),
  }).catch(() => undefined);
  return errorId;
}

export function installGlobalErrorHandlers(): void {
  if (globalHandlersInstalled || typeof window === "undefined") return;
  globalHandlersInstalled = true;
  window.addEventListener("error", (event) => {
    const err = event.error instanceof Error ? event.error : undefined;
    const message = err?.message || event.message || "Unhandled window error";
    const loc = event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : undefined;
    reportClientError({
      source: "window_error",
      message: loc && !message.includes(event.filename) ? `${message} (${loc})` : message,
      stack: err?.stack,
    });
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const err = reason instanceof Error ? reason : undefined;
    reportClientError({
      source: "unhandled_rejection",
      message: err?.message ?? (typeof reason === "string" ? reason : String(reason ?? "Unhandled promise rejection")),
      stack: err?.stack,
    });
  });
}

export function buildFeedbackIssueUrl(options: {
  version?: string;
  daemonBuildId?: string;
  desktopMeta?: DesktopDiagnosticsMeta | null;
  errorId?: string;
  errorSummary?: string;
} = {}): string {
  const bridge = getDesktopBridge();
  const version = options.desktopMeta?.appVersion ?? bridge?.appVersion ?? options.version ?? "unknown";
  const connKind = options.desktopMeta?.connectionKind ?? bridge?.connection.kind ?? "web";
  const osLine = options.desktopMeta
    ? `${options.desktopMeta.platform} (${options.desktopMeta.arch}, ${options.desktopMeta.osRelease})`
    : typeof navigator !== "undefined" ? navigator.userAgent : "unknown";
  const runtimeLine = options.desktopMeta
    ? `Electron ${options.desktopMeta.electronVersion || "n/a"} / Node ${options.desktopMeta.nodeVersion}`
    : bridge ? `Desktop (${bridge.platform})` : "Browser Web Console";

  const title = options.errorSummary
    ? `[Bug] ${options.errorSummary.replace(/\s+/g, " ").slice(0, 72)}`
    : "[Bug] ";

  const lines = [
    "### 问题描述",
    options.errorSummary
      ? `> ${options.errorSummary.slice(0, 400)}${options.errorId ? `\n> 错误编号：\`${options.errorId}\`` : ""}`
      : "请描述遇到的问题、预期行为与复现步骤：",
    "",
    "### 环境信息",
    `- Tomia 版本：v${version}${options.daemonBuildId && options.daemonBuildId !== "dev" ? ` (build ${options.daemonBuildId})` : ""}`,
    `- 操作系统 / 客户端：${osLine}`,
    `- 运行时：${runtimeLine}`,
    `- 连接模式：${connKind}`,
    "",
    "### 诊断包",
    "（请在「设置 → 日志与诊断」点击「导出诊断包 (.zip)」并将生成的文件拖拽到此处；诊断包已自动脱敏密钥与家目录路径，不含对话正文。）",
  ];
  const params = new URLSearchParams({ title, body: lines.join("\n") });
  return `${TOMIA_REPO_URL}/issues/new?${params.toString()}`;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function exportDiagnosticBundle(): Promise<{ saved: boolean; path?: string; filename?: string; fileCount?: number }> {
  const bridge = getDesktopBridge();
  const errors = getRecentClientErrors();
  if (bridge?.exportDiagnostics) {
    let daemonFiles: Array<{ name: string; content: string }> | undefined;
    try {
      const bundle = await rpc<{ files?: Array<{ name: string; content: string }> }>("diagnostics.bundle", { include_doctor: true });
      if (Array.isArray(bundle.files)) daemonFiles = bundle.files;
    } catch { /* desktop main falls back to local disk logs */ }
    return bridge.exportDiagnostics({ daemonFiles, clientErrors: errors });
  }
  const res = await fetch("/api/diagnostics/bundle");
  if (!res.ok) throw new Error(`导出诊断包失败 (HTTP ${res.status})`);
  const blob = await res.blob();
  const disposition = res.headers.get("content-disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  const filename = match?.[1] ?? `tomia-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.zip`;
  triggerBlobDownload(blob, filename);
  return { saved: true, filename };
}

export async function downloadDiagnosticLogFile(fileName: string): Promise<{ truncated: boolean; filename: string }> {
  const res = await fetch(`/api/diagnostics/log?file=${encodeURIComponent(fileName)}`);
  if (!res.ok) throw new Error(`下载日志失败 (HTTP ${res.status})`);
  const blob = await res.blob();
  const truncated = res.headers.get("x-tomia-truncated") === "1";
  const disposition = res.headers.get("content-disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  const filename = match?.[1] ?? fileName;
  triggerBlobDownload(blob, filename);
  return { truncated, filename };
}
