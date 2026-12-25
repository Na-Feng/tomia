import { useCallback, useEffect, useState } from "react";
import { rpc } from "../api";
import { getDesktopBridge, isRemoteDesktop } from "../desktop";
import { IconCheck, IconCopy, IconFolder, IconRefresh, IconSpinner, IconTrash } from "../icons";
import { pushToast } from "../toast";
import { SettingsPageHeader, SettingsRow, SettingsSection } from "./SettingsPrimitives";

interface StorageSummary {
  data_dir: string;
  total_bytes: number;
  reclaimable_bytes: number;
  categories: {
    database: {
      bytes: number;
      backup_bytes: number;
      backup_count: number;
      threads: number;
      archived_threads: number;
      thread_items: number;
      events: number;
      prunable_events: number;
      dedup_rows: number;
      auto_vacuum: "none" | "full" | "incremental";
      freelist_bytes: number;
    };
    artifacts: {
      bytes: number;
      file_count: number;
      indexed_count: number;
      orphan_count: number;
      orphan_bytes: number;
    };
    engine_home: {
      bytes: number;
      temp_bytes: number;
      temp_entries: number;
      reclaimable_temp_bytes: number;
    };
    logs: {
      bytes: number;
      file_count: number;
    };
    other: {
      bytes: number;
      tmp_bytes: number;
    };
  };
}

interface StorageCleanupResult {
  report: {
    prunedEvents: number;
    prunedDedup: number;
    prunedArtifactRows: number;
    prunedArtifactFiles: number;
    prunedTempEntries: number;
    freedBytes: number;
    vacuumed: "none" | "incremental" | "full";
  };
  before_bytes: number;
  after_bytes: number;
  freed_total_bytes: number;
  summary: StorageSummary;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatPercent(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  const pct = (part / total) * 100;
  return pct < 1 ? "<1%" : `${Math.round(pct)}%`;
}

export function StorageSettingsTab() {
  const bridge = getDesktopBridge();
  const remoteDesktop = isRemoteDesktop();
  const [summary, setSummary] = useState<StorageSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [cleaning, setCleaning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedDir, setCopiedDir] = useState(false);
  const [lastCleanup, setLastCleanup] = useState<StorageCleanupResult | null>(null);

  const loadSummary = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await rpc<StorageSummary>("storage.summary", {});
      setSummary(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  async function handleCleanup() {
    if (cleaning) return;
    setCleaning(true);
    setError(null);
    try {
      const result = await rpc<StorageCleanupResult>("storage.cleanup", {});
      setSummary(result.summary);
      setLastCleanup(result);
      const freed = result.freed_total_bytes;
      const items = result.report.prunedEvents + result.report.prunedDedup + result.report.prunedArtifactRows + result.report.prunedTempEntries;
      if (freed > 0) {
        pushToast(`已释放 ${formatBytes(freed)}`, "ok");
      } else if (items > 0 || result.report.vacuumed !== "none") {
        pushToast("已完成数据库整理与记录清理", "ok");
      } else {
        pushToast("当前暂无可清理的冗余空间", "info");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      pushToast(message, "err");
    } finally {
      setCleaning(false);
    }
  }

  function copyDataDir() {
    if (!summary?.data_dir) return;
    void navigator.clipboard.writeText(summary.data_dir).then(() => {
      setCopiedDir(true);
      window.setTimeout(() => setCopiedDir(false), 1500);
    });
  }

  const db = summary?.categories.database;
  const art = summary?.categories.artifacts;
  const engine = summary?.categories.engine_home;
  const logs = summary?.categories.logs;
  const other = summary?.categories.other;
  const totalBytes = summary?.total_bytes ?? 0;
  const dbTotalBytes = (db?.bytes ?? 0) + (db?.backup_bytes ?? 0);
  const hasCleanupItems = Boolean(
    summary && (
      summary.reclaimable_bytes > 0 ||
      (db?.prunable_events ?? 0) > 0 ||
      (art?.orphan_count ?? 0) > 0
    ),
  );

  const segments = summary
    ? [
        { key: "engine", label: "引擎缓存", bytes: engine!.bytes, color: "var(--link)" },
        { key: "artifacts", label: "附件与图片", bytes: art!.bytes, color: "var(--warn)" },
        { key: "database", label: "数据库", bytes: dbTotalBytes, color: "var(--ok)" },
        { key: "logs", label: "日志", bytes: logs!.bytes, color: "var(--muted)" },
        { key: "other", label: "其他", bytes: other!.bytes, color: "var(--border-strong)" },
      ].filter((seg) => seg.bytes > 0)
    : [];

  return (
    <div className="space-y-6">
      <SettingsPageHeader
        title="存储与空间"
        description="查看本机运行数据占用，安全回收孤儿附件、过期临时缓存与数据库空闲页。"
        action={(
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={loading || cleaning}
              onClick={() => void loadSummary()}
              className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-45 cursor-pointer"
            >
              <IconRefresh size={14} className={loading ? "animate-spin" : undefined} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              disabled={loading || cleaning || !summary}
              onClick={() => void handleCleanup()}
              className="flex h-8 items-center gap-1.5 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 disabled:opacity-45 cursor-pointer"
            >
              {cleaning ? <IconSpinner size={14} className="animate-spin" /> : <IconTrash size={14} />}
              <span>{cleaning ? "清理中…" : "清理空间"}</span>
            </button>
          </div>
        )}
      />

      {error && (
        <div className="rounded-xl border border-[var(--err)]/30 bg-[var(--err-soft)] px-4 py-3 text-xs text-[var(--err)]">
          {error}
        </div>
      )}

      {lastCleanup && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-[var(--ok)]/25 bg-[var(--ok-soft)] px-4 py-2.5 text-xs text-[var(--ok)]">
          <span className="font-medium">
            {lastCleanup.freed_total_bytes > 0 ? `本次已释放 ${formatBytes(lastCleanup.freed_total_bytes)}` : "本次清理完成"}
          </span>
          <span className="text-[var(--text-secondary)]">
            {[
              lastCleanup.report.prunedEvents > 0 ? `事件 ${lastCleanup.report.prunedEvents} 条` : "",
              lastCleanup.report.prunedArtifactFiles > 0 ? `孤儿附件 ${lastCleanup.report.prunedArtifactFiles} 个` : "",
              lastCleanup.report.prunedTempEntries > 0 ? `临时项 ${lastCleanup.report.prunedTempEntries} 处` : "",
              lastCleanup.report.vacuumed !== "none" ? "已压缩数据库" : "",
            ].filter(Boolean).join(" · ") || "各项均处于干净状态"}
          </span>
        </div>
      )}

      <SettingsSection title="总览">
        {loading && !summary ? (
          <div className="flex items-center gap-2 px-5 py-5 text-xs text-[var(--muted)]">
            <IconSpinner size={14} className="animate-spin" />
            <span>正在统计存储占用…</span>
          </div>
        ) : summary ? (
          <div className="space-y-4 px-5 py-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <div className="text-xs text-[var(--muted)]">运行目录总占用</div>
                <div className="mt-1 flex items-baseline gap-2.5">
                  <span className="font-mono text-2xl font-semibold tabular-nums text-[var(--text)]">
                    {formatBytes(totalBytes)}
                  </span>
                  {hasCleanupItems ? (
                    <span className="rounded-full bg-[var(--warn-soft)] px-2 py-0.5 text-2xs font-medium text-[var(--warn)] tabular-nums">
                      {summary.reclaimable_bytes > 0
                        ? `约可释放 ${formatBytes(summary.reclaimable_bytes)}`
                        : `可整理 ${(db?.prunable_events ?? 0) + (art?.orphan_count ?? 0)} 条记录`}
                    </span>
                  ) : (
                    <span className="rounded-full bg-[var(--ok-soft)] px-2 py-0.5 text-2xs font-medium text-[var(--ok)]">
                      空间整洁
                    </span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={copyDataDir}
                  className="flex h-7 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-2xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  {copiedDir ? <IconCheck size={12} className="text-[var(--ok)]" /> : <IconCopy size={12} />}
                  <span>{copiedDir ? "已复制路径" : "复制目录"}</span>
                </button>
                {!remoteDesktop && bridge?.revealInFileManager && (
                  <button
                    type="button"
                    onClick={() => void bridge.revealInFileManager?.(summary.data_dir)}
                    className="flex h-7 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-2xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                  >
                    <IconFolder size={12} />
                    <span>打开目录</span>
                  </button>
                )}
              </div>
            </div>

            {segments.length > 0 && (
              <div className="space-y-2">
                <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-[var(--panel-alt)]">
                  {segments.map((seg) => (
                    <div
                      key={seg.key}
                      style={{
                        width: `${Math.max(1.5, (seg.bytes / Math.max(1, totalBytes)) * 100)}%`,
                        backgroundColor: seg.color,
                      }}
                      className="h-full first:rounded-l-full last:rounded-r-full transition-[width] duration-200"
                      title={`${seg.label}: ${formatBytes(seg.bytes)} (${formatPercent(seg.bytes, totalBytes)})`}
                    />
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-[var(--muted)]">
                  {segments.map((seg) => (
                    <span key={seg.key} className="inline-flex items-center gap-1.5 tabular-nums">
                      <span className="h-2 w-2 rounded-full" style={{ backgroundColor: seg.color }} />
                      <span>{seg.label}</span>
                      <span className="font-mono text-[var(--text-secondary)]">{formatBytes(seg.bytes)}</span>
                    </span>
                  ))}
                </div>
              </div>
            )}

            <div className="truncate font-mono text-2xs text-[var(--muted)]" title={summary.data_dir}>
              {summary.data_dir}
            </div>
          </div>
        ) : null}
      </SettingsSection>

      {summary && db && art && engine && logs && other && (
        <SettingsSection title="占用明细">
          <SettingsRow
            label="对话数据库"
            description={`${db.threads} 个会话${db.archived_threads > 0 ? `（已归档 ${db.archived_threads}）` : ""} · ${db.thread_items} 条对话记录 · ${db.events} 条事件${db.prunable_events > 0 ? `（可裁剪 ${db.prunable_events}）` : ""}${db.backup_count > 0 ? ` · ${db.backup_count} 份迁移备份 (${formatBytes(db.backup_bytes)})` : ""}`}
          >
            <div className="text-right font-mono text-xs tabular-nums text-[var(--text)]">
              <div>{formatBytes(dbTotalBytes)}</div>
              {db.freelist_bytes > 0 && <div className="text-2xs text-[var(--warn)]">空闲页 {formatBytes(db.freelist_bytes)}</div>}
            </div>
          </SettingsRow>
          <SettingsRow
            label="附件与图片"
            description={`${art.file_count} 个本地文件 · ${art.indexed_count} 条索引${art.orphan_count > 0 ? ` · 含 ${art.orphan_count} 个未引用可清理 (${formatBytes(art.orphan_bytes)})` : ""}`}
          >
            <span className="font-mono text-xs tabular-nums text-[var(--text)]">{formatBytes(art.bytes)}</span>
          </SettingsRow>
          <SettingsRow
            label="引擎缓存与临时文件"
            description={engine.temp_bytes > 0
              ? `隔离目录配置与会话缓存，其中临时缓存 ${formatBytes(engine.temp_bytes)}${engine.reclaimable_temp_bytes > 0 ? `（可清理 ${formatBytes(engine.reclaimable_temp_bytes)}）` : ""}`
              : "Codex / Claude / Pi 隔离运行目录"}
          >
            <span className="font-mono text-xs tabular-nums text-[var(--text)]">{formatBytes(engine.bytes)}</span>
          </SettingsRow>
          <SettingsRow
            label="运行日志"
            description={`${logs.file_count} 个日志文件，自动按天轮转清理`}
          >
            <span className="font-mono text-xs tabular-nums text-[var(--text)]">{formatBytes(logs.bytes)}</span>
          </SettingsRow>
          {other.bytes > 0 && (
            <SettingsRow
              label="其他运行数据"
              description={other.tmp_bytes > 0 ? `含临时文件 ${formatBytes(other.tmp_bytes)} 与工作区隔离数据` : "工作区隔离与运行期状态文件"}
            >
              <span className="font-mono text-xs tabular-nums text-[var(--text)]">{formatBytes(other.bytes)}</span>
            </SettingsRow>
          )}
        </SettingsSection>
      )}
    </div>
  );
}
