import { useCallback, useEffect, useState } from "react";
import { rpc } from "../api";
import { getDesktopBridge, openExternalUrl, type DesktopDiagnosticsMeta } from "../desktop";
import {
  buildFeedbackIssueUrl, downloadDiagnosticLogFile, exportDiagnosticBundle, getRecentClientErrors,
} from "../diagnostics";
import {
  IconCheck, IconCopy, IconDownload, IconFolder, IconParentDir, IconRefresh, IconSearch, IconSpinner, IconWarning,
} from "../icons";
import { useWorkbench } from "../store";
import { pushToast } from "../toast";
import { SegmentedControl, SettingsPageHeader, SettingsRow, SettingsSection } from "./SettingsPrimitives";

type LogLevel = "debug" | "info" | "warn" | "error";
type LogFilter = "all" | LogLevel;

interface DiagnosticLogEntry {
  ts: string;
  level: LogLevel;
  event: string;
  fields: Record<string, unknown>;
}

interface LogFileSummary {
  name: string;
  size: number;
  mtime: string;
}

interface LogsListPayload {
  entries: DiagnosticLogEntry[];
  total_matched: number;
  truncated: boolean;
  files: LogFileSummary[];
  log_dir: string;
  current_level: LogLevel;
}

interface DoctorPayload {
  daemon?: string;
  version?: string;
  schema_version?: number;
  pending_approvals?: number;
  subprocesses?: number;
  engines?: Record<string, string>;
  [key: string]: unknown;
}

const LOG_LEVEL_OPTIONS: Array<{ id: LogLevel; label: string }> = [
  { id: "error", label: "Error" },
  { id: "warn", label: "Warn" },
  { id: "info", label: "Info" },
  { id: "debug", label: "Debug" },
];

const FILTER_OPTIONS: Array<{ id: LogFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "error", label: "Error" },
  { id: "warn", label: "Warn+" },
  { id: "info", label: "Info+" },
  { id: "debug", label: "Debug+" },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatShortTime(ts: string): string {
  if (!ts) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts.slice(11, 19);
  return date.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function levelBadgeClass(level: LogLevel): string {
  if (level === "error") return "bg-[var(--err-soft)] text-[var(--err)]";
  if (level === "warn") return "bg-[var(--warn-soft)] text-[var(--warn)]";
  if (level === "debug") return "bg-[var(--panel-alt)] text-[var(--muted)]";
  return "bg-[var(--link-soft)] text-[var(--link)]";
}

function summarizeFields(fields: Record<string, unknown>): string {
  const keys = Object.keys(fields);
  if (keys.length === 0) return "";
  const parts: string[] = [];
  for (const key of keys.slice(0, 4)) {
    const val = fields[key];
    const rendered = typeof val === "string" ? val : JSON.stringify(val);
    if (rendered !== undefined) parts.push(`${key}=${rendered.slice(0, 90)}`);
  }
  return parts.join(" · ");
}

export function DiagnosticsSettingsTab() {
  const state = useWorkbench();
  const bridge = getDesktopBridge();
  const [desktopMeta, setDesktopMeta] = useState<DesktopDiagnosticsMeta | null>(null);
  const [logs, setLogs] = useState<LogsListPayload | null>(null);
  const [loadingLogs, setLoadingLogs] = useState(true);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [filterLevel, setFilterLevel] = useState<LogFilter>("all");
  const [query, setQuery] = useState("");
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);
  const [savingLevel, setSavingLevel] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [doctor, setDoctor] = useState<DoctorPayload | null>(null);
  const [loadingDoctor, setLoadingDoctor] = useState(false);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const [copiedDoctor, setCopiedDoctor] = useState(false);
  const clientErrorCount = getRecentClientErrors().length;

  useEffect(() => {
    if (!bridge?.getDiagnosticsMeta) return;
    void bridge.getDiagnosticsMeta().then((meta) => setDesktopMeta(meta)).catch(() => undefined);
  }, [bridge]);

  const loadLogs = useCallback(async (level = filterLevel, q = query) => {
    setLoadingLogs(true);
    setLogsError(null);
    try {
      const payload = await rpc<LogsListPayload>("diagnostics.logs.list", {
        level,
        ...(q.trim() ? { query: q.trim() } : {}),
        limit: 200,
      });
      setLogs(payload);
      setExpandedIndex(null);
    } catch (error) {
      setLogsError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingLogs(false);
    }
  }, [filterLevel, query]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadLogs(filterLevel, query); }, query ? 220 : 0);
    return () => window.clearTimeout(timer);
  }, [filterLevel, query, loadLogs]);

  async function handleSetLevel(level: LogLevel) {
    setSavingLevel(true);
    try {
      await rpc("diagnostics.log_level.set", { level });
      setLogs((prev) => (prev ? { ...prev, current_level: level } : prev));
      pushToast(`守护进程日志级别已切换为 ${level.toUpperCase()}`, "ok");
    } catch (error) {
      pushToast(`切换日志级别失败：${error instanceof Error ? error.message : String(error)}`, "err");
    } finally {
      setSavingLevel(false);
    }
  }

  async function handleExportBundle() {
    setExporting(true);
    try {
      const res = await exportDiagnosticBundle();
      if (res.saved) {
        pushToast(res.path ? `诊断包已保存至 ${res.path}` : `诊断包已开始下载 (${res.filename ?? "zip"})`, "ok");
      }
    } catch (error) {
      pushToast(`导出诊断包失败：${error instanceof Error ? error.message : String(error)}`, "err");
    } finally {
      setExporting(false);
    }
  }

  async function handleOpenLogsDir() {
    if (!bridge?.openLogsDir) return;
    const ok = await bridge.openLogsDir().catch(() => false);
    if (!ok) pushToast("无法打开本地日志目录", "err");
  }

  function handleOpenFeedback() {
    openExternalUrl(buildFeedbackIssueUrl({
      version: state.appVersion ?? undefined,
      daemonBuildId: state.daemonBuildId ?? undefined,
      desktopMeta,
    }));
  }

  async function handleRunDoctor() {
    setLoadingDoctor(true);
    setDoctorError(null);
    try {
      const result = await rpc<DoctorPayload>("doctor", {});
      setDoctor(result);
    } catch (error) {
      setDoctorError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingDoctor(false);
    }
  }

  async function handleCopyDoctor() {
    if (!doctor) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(doctor, null, 2));
      setCopiedDoctor(true);
      window.setTimeout(() => setCopiedDoctor(false), 1500);
    } catch {
      pushToast("复制体检结果失败", "err");
    }
  }

  async function handleDownloadFile(name: string) {
    try {
      const res = await downloadDiagnosticLogFile(name);
      pushToast(res.truncated ? `文件较大，已下载脱敏后的最新尾部 (${res.filename})` : `已下载 ${res.filename}`, "ok");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "err");
    }
  }

  return (
    <div>
      <SettingsPageHeader
        title="日志与诊断"
        description="导出脱敏诊断包、运行环境体检或查看守护进程实时错误日志，便于跨平台问题反馈与定位。"
      />
      <div className="space-y-5">
        <SettingsSection title="问题反馈与诊断导出">
          <SettingsRow
            label="导出脱敏诊断包"
            description="汇总桌面端与守护进程近期日志、运行环境与引擎体检；自动脱敏密钥与家目录路径，不含对话正文"
          >
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleExportBundle()}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {exporting ? <IconSpinner size={14} className="animate-spin" /> : <IconDownload size={14} />}
              <span>{exporting ? "正在打包…" : "导出诊断包 (.zip)"}</span>
            </button>
          </SettingsRow>
          <SettingsRow
            label="反馈问题"
            description="打开已预填版本号、构建哈希与系统平台的 GitHub Issue，拖拽诊断包即可协助定位"
          >
            <button
              type="button"
              onClick={handleOpenFeedback}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <span>反馈问题 (GitHub)</span>
              <IconParentDir size={12} />
            </button>
          </SettingsRow>
          {bridge?.openLogsDir && (
            <SettingsRow
              label="桌面端日志目录"
              description={desktopMeta?.desktopLogsDir ? desktopMeta.desktopLogsDir : "包含 desktop.jsonl 及轮转历史日志"}
            >
              <button
                type="button"
                onClick={() => void handleOpenLogsDir()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                <IconFolder size={14} />
                <span>打开日志目录</span>
              </button>
            </SettingsRow>
          )}
        </SettingsSection>

        <SettingsSection title="运行环境体检 (Doctor)">
          <SettingsRow
            label="检查引擎与守护进程状态"
            description="探测 Claude / Codex / Antigravity / Pi 版本、数据库 Schema 与活跃子进程"
          >
            <div className="flex items-center gap-2">
              {doctor && (
                <button
                  type="button"
                  onClick={() => void handleCopyDoctor()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  {copiedDoctor ? <IconCheck size={14} className="text-[var(--ok)]" /> : <IconCopy size={14} />}
                  <span>{copiedDoctor ? "已复制" : "复制 JSON"}</span>
                </button>
              )}
              <button
                type="button"
                disabled={loadingDoctor}
                onClick={() => void handleRunDoctor()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer"
              >
                <IconRefresh size={14} className={loadingDoctor ? "animate-spin" : ""} />
                <span>{loadingDoctor ? "检测中…" : doctor ? "重新体检" : "运行体检"}</span>
              </button>
            </div>
          </SettingsRow>
          {doctorError && (
            <div className="px-4 py-3 text-xs text-[var(--err)]">体检失败：{doctorError}</div>
          )}
          {doctor && (
            <div className="space-y-3 px-4 py-3 text-xs">
              <div className="flex flex-wrap gap-2 font-mono text-[var(--text-secondary)]">
                <span className="rounded-md bg-[var(--panel-alt)] px-2 py-1">daemon: {String(doctor.daemon ?? "ok")}</span>
                <span className="rounded-md bg-[var(--panel-alt)] px-2 py-1">v{String(doctor.version ?? "")}</span>
                <span className="rounded-md bg-[var(--panel-alt)] px-2 py-1">schema: {String(doctor.schema_version ?? "-")}</span>
                <span className="rounded-md bg-[var(--panel-alt)] px-2 py-1">subprocesses: {String(doctor.subprocesses ?? 0)}</span>
                <span className="rounded-md bg-[var(--panel-alt)] px-2 py-1">pending_approvals: {String(doctor.pending_approvals ?? 0)}</span>
              </div>
              {doctor.engines && (
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {Object.entries(doctor.engines).map(([name, status]) => {
                    const unavailable = String(status).startsWith("unavailable:");
                    return (
                      <div key={name} className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2">
                        <span className="font-mono font-medium text-[var(--text)]">{name}</span>
                        <span className={`truncate font-mono text-2xs ${unavailable ? "text-[var(--muted)]" : "text-[var(--ok)]"}`} title={String(status)}>
                          {unavailable ? "未安装 / 不可用" : String(status)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </SettingsSection>

        <SettingsSection title="守护进程运行日志">
          <SettingsRow
            label="日志记录级别"
            description="即时生效无需重启；排查问题时可临时切到 Debug，完成后切回 Info"
          >
            <div className={savingLevel ? "pointer-events-none opacity-60" : ""}>
              <SegmentedControl
                value={logs?.current_level ?? "info"}
                options={LOG_LEVEL_OPTIONS}
                onChange={(level) => void handleSetLevel(level)}
              />
            </div>
          </SettingsRow>
          <div className="space-y-3 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] p-0.5">
                {FILTER_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setFilterLevel(opt.id)}
                    className={`h-7 rounded-md px-2 text-2xs font-medium transition-colors cursor-pointer ${
                      filterLevel === opt.id
                        ? "bg-[var(--panel)] text-[var(--text)] shadow-xs"
                        : "text-[var(--muted)] hover:text-[var(--text)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <label className="flex h-8 min-w-[180px] flex-1 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[var(--muted)] focus-within:border-[var(--border-strong)]">
                <IconSearch size={14} />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="筛选事件名或关键词…"
                  className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none"
                />
              </label>
              <button
                type="button"
                disabled={loadingLogs}
                onClick={() => void loadLogs(filterLevel, query)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer"
              >
                <IconRefresh size={14} className={loadingLogs ? "animate-spin" : ""} />
                <span>刷新</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-[var(--muted)]">
              <span>
                {logs ? `显示最新 ${logs.entries.length} / ${logs.total_matched} 条${logs.truncated ? "（已截断，完整历史请下载文件）" : ""}` : "正在读取日志…"}
              </span>
              {clientErrorCount > 0 && (
                <span className="inline-flex items-center gap-1 text-[var(--warn)]">
                  <IconWarning size={12} />
                  本次前端会话捕获 {clientErrorCount} 条异常（已写入日志）
                </span>
              )}
            </div>

            {logsError ? (
              <div className="rounded-lg border border-[var(--border)] bg-[var(--err-soft)] px-3 py-2 text-xs text-[var(--err)]">
                读取日志失败：{logsError}
              </div>
            ) : (
              <div className="max-h-96 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--bg)] font-mono text-xs">
                {logs && logs.entries.length === 0 ? (
                  <div className="px-4 py-8 text-center text-[var(--muted)]">暂无匹配的日志记录</div>
                ) : (
                  (logs?.entries ?? []).map((entry, idx) => {
                    const expanded = expandedIndex === idx;
                    const summary = summarizeFields(entry.fields);
                    return (
                      <div key={`${entry.ts}-${entry.event}-${idx}`} className="border-b border-[var(--border)] last:border-b-0">
                        <button
                          type="button"
                          onClick={() => setExpandedIndex(expanded ? null : idx)}
                          className="flex w-full items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-[var(--hover)] cursor-pointer"
                        >
                          <span className="shrink-0 text-2xs tabular-nums text-[var(--muted)]">{formatShortTime(entry.ts)}</span>
                          <span className={`shrink-0 rounded px-1.5 py-0.5 text-2xs font-medium uppercase ${levelBadgeClass(entry.level)}`}>
                            {entry.level}
                          </span>
                          <span className="shrink-0 font-medium text-[var(--text)]">{entry.event}</span>
                          {summary && <span className="min-w-0 flex-1 truncate text-[var(--muted)]">{summary}</span>}
                        </button>
                        {expanded && (
                          <pre className="overflow-x-auto border-t border-[var(--border)] bg-[var(--panel-alt)]/55 px-3 py-2 text-2xs text-[var(--text-secondary)]">
                            {JSON.stringify({ ts: entry.ts, level: entry.level, event: entry.event, ...entry.fields }, null, 2)}
                          </pre>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </SettingsSection>

        {logs && logs.files.length > 0 && (
          <SettingsSection title="日志文件">
            {logs.files.map((file) => (
              <SettingsRow
                key={file.name}
                label={file.name}
                description={`${formatBytes(file.size)} · 更新于 ${new Date(file.mtime).toLocaleString()}`}
              >
                <button
                  type="button"
                  onClick={() => void handleDownloadFile(file.name)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  <IconDownload size={14} />
                  <span>下载</span>
                </button>
              </SettingsRow>
            ))}
          </SettingsSection>
        )}
      </div>
    </div>
  );
}
