import {
  IconCheck, IconClose, IconDone, IconDownload, IconParentDir, IconRefresh, IconSpinner, IconWarning,
} from "../icons";
import { illustration } from "../mascotAssets";
import { getDesktopBridge, openExternalUrl } from "../desktop";
import { pushToast } from "../toast";
import { groupAssistantRuns, isActiveAssistantStatus } from "../assistantTimeline";
import { store } from "../store";
import {
  beginInstallConfirm, checkForUpdates, deriveUpdateView, dismissUpdateVersion, formatCheckedAgo, formatUpdateBytes,
  formatUpdateDate, formatUpdateSpeed, installDesktopUpdate, openUpdateModal, setDesktopAutoDownload, shouldShowUpdateBanner,
  startDesktopDownload, TOMIA_RELEASES_URL, TOMIA_REPO_URL, useUpdateState, type UpdatePhase, type UpdateView,
} from "../update";

export function useResolvedUpdateView(fallbackVersion?: string): UpdateView {
  const state = useUpdateState();
  const bridge = getDesktopBridge();
  return deriveUpdateView(state, {
    fallbackVersion: bridge?.appVersion ?? fallbackVersion ?? "0.0.3",
    hasDesktopBridge: Boolean(bridge),
    isPackaged: bridge?.isPackaged,
  });
}

export function UpdateStatusBadge({ phase, errorSource }: { phase: UpdatePhase; errorSource?: "desktop" | "rpc" }) {
  if (phase === "checking") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--panel-alt)] px-2.5 py-0.5 text-2xs font-medium text-[var(--muted)]">
        <IconSpinner size={12} className="animate-spin" />
        <span>正在检查</span>
      </span>
    );
  }
  if (phase === "downloading") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--link-soft)] px-2.5 py-0.5 text-2xs font-medium text-[var(--link)]">
        <IconSpinner size={12} className="animate-spin" />
        <span>正在下载</span>
      </span>
    );
  }
  if (phase === "downloaded") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--ok-soft)] px-2.5 py-0.5 text-2xs font-medium text-[var(--ok)]">
        <IconDone size={12} />
        <span>已就绪</span>
      </span>
    );
  }
  if (phase === "installing") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--panel-alt)] px-2.5 py-0.5 text-2xs font-medium text-[var(--muted)]">
        <IconSpinner size={12} className="animate-spin" />
        <span>正在重启安装</span>
      </span>
    );
  }
  if (phase === "available") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--link-soft)] px-2.5 py-0.5 text-2xs font-medium text-[var(--link)]">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--link)] animate-pulse" />
        <span>发现新版本</span>
      </span>
    );
  }
  if (phase === "up-to-date") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--ok-soft)] px-2.5 py-0.5 text-2xs font-medium text-[var(--ok)]">
        <IconCheck size={12} />
        <span>已是最新</span>
      </span>
    );
  }
  if (phase === "error") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--err-soft)] px-2.5 py-0.5 text-2xs font-medium text-[var(--err)]">
        <IconWarning size={12} />
        <span>{errorSource === "desktop" ? "更新失败" : "检查失败"}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--panel-alt)] px-2.5 py-0.5 text-2xs font-medium text-[var(--muted)]">
      <span>待检查</span>
    </span>
  );
}

export function UpdateProgressBar({ view, compact = false }: { view: UpdateView; compact?: boolean }) {
  const percent = Math.round(view.progress?.percent ?? 0);
  const transferred = view.progress?.transferred ?? 0;
  const total = view.progress?.total ?? 0;
  const speed = formatUpdateSpeed(view.progress?.bytesPerSecond ?? 0);
  const indeterminate = percent <= 0 && transferred <= 0;

  if (compact) {
    return (
      <div className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--border)]">
        {indeterminate ? (
          <div className="live-beam-track h-full w-full" />
        ) : (
          <div className="h-full rounded-full bg-[var(--link)] transition-[width] duration-200" style={{ width: `${Math.min(100, Math.max(4, percent))}%` }} />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--panel-alt)] ring-1 ring-inset ring-[var(--border)]">
        {indeterminate ? (
          <div className="live-beam-track h-full w-full" />
        ) : (
          <div
            className="h-full rounded-full bg-[var(--link)] transition-[width] duration-200"
            style={{ width: `${Math.min(100, Math.max(2, percent))}%` }}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-2xs tabular-nums text-[var(--muted)]">
        <span>
          {total > 0
            ? `${formatUpdateBytes(transferred)} / ${formatUpdateBytes(total)}`
            : transferred > 0
              ? `已下载 ${formatUpdateBytes(transferred)}`
              : "正在连接发布服务器…"}
        </span>
        <span>
          {speed ? `${speed} · ` : ""}{indeterminate ? "准备中…" : `${percent}%`}
        </span>
      </div>
    </div>
  );
}

export async function runPrimaryDownload(): Promise<void> {
  const res = await startDesktopDownload();
  if (res?.phase === "error" && res.error) {
    pushToast(`下载更新失败：${res.error}`, "err");
  }
}

export async function runInstallNow(): Promise<void> {
  const ok = await installDesktopUpdate();
  if (!ok) pushToast("当前尚未下载可安装的更新包", "warn");
}

export function getActiveWorkCount(): number {
  const snap = store.getSnapshot();
  let count = 0;
  for (const items of Object.values(snap.itemsByThread)) {
    count += groupAssistantRuns(items).filter((run) => isActiveAssistantStatus(run.status)).length;
  }
  count += snap.runs.filter((run) => run.status === "RUNNING").length;
  return count;
}

export function requestInstallNow(): void {
  if (getActiveWorkCount() > 0) {
    beginInstallConfirm();
    return;
  }
  void runInstallNow();
}

export function UpdateBanner({ fallbackVersion }: { fallbackVersion?: string }) {
  const view = useResolvedUpdateView(fallbackVersion);
  if (!shouldShowUpdateBanner(view)) return null;

  const percent = Math.round(view.progress?.percent ?? 0);
  const speed = formatUpdateSpeed(view.progress?.bytesPerSecond ?? 0);
  const surface = view.phase === "downloaded"
    ? "bg-[var(--ok-soft)] border-[var(--border)]"
    : view.phase === "error"
      ? "bg-[var(--err-soft)] border-[var(--border)]"
      : "bg-[var(--panel-alt)] border-[var(--border)]";

  return (
    <div role="status" className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs ${surface}`}>
      <div className="flex min-w-0 items-center gap-2.5 text-[var(--text-secondary)]">
        {view.phase === "error" ? (
          <IconWarning size={14} className="shrink-0 text-[var(--err)]" />
        ) : (
          <img
            src={illustration("scene-update")}
            width={22}
            height={22}
            alt=""
            className="shrink-0"
          />
        )}
        {view.phase === "downloading" ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="font-medium text-[var(--text)]">
              正在下载{view.latestVersion ? ` v${view.latestVersion}` : "更新"}
            </span>
            <UpdateProgressBar view={view} compact />
            <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">
              {percent > 0 ? `${percent}%` : "准备中"}{speed ? ` · ${speed}` : ""}
            </span>
          </div>
        ) : view.phase === "downloaded" ? (
          <span className="truncate text-[var(--text)]">
            Tomia <span className="font-mono font-semibold">v{view.latestVersion ?? view.currentVersion}</span> 已下载就绪，重启后自动完成安装
          </span>
        ) : view.phase === "error" ? (
          <span className="truncate text-[var(--err)]">
            应用内更新失败：{view.error}
          </span>
        ) : (
          <span className="truncate">
            发现新版本 <span className="font-mono font-semibold text-[var(--text)]">v{view.latestVersion}</span>
            <span className="ml-2 font-mono text-2xs text-[var(--muted)]">v{view.currentVersion} → v{view.latestVersion}</span>
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => openUpdateModal()}
          className="h-7 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
        >
          {view.phase === "downloading" ? "查看进度" : "查看详情"}
        </button>

        {view.phase === "downloaded" ? (
          <button
            type="button"
            onClick={() => requestInstallNow()}
            className="h-7 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
          >
            立即重启安装
          </button>
        ) : view.phase === "available" ? (
          view.canAutoUpdate ? (
            <button
              type="button"
              onClick={() => { openUpdateModal(); void runPrimaryDownload(); }}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
            >
              <IconDownload size={12} />
              <span>立即更新</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => openExternalUrl(view.releaseUrl)}
              className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
            >
              <span>前往下载</span>
              <IconParentDir size={12} />
            </button>
          )
        ) : view.phase === "error" ? (
          <button
            type="button"
            onClick={() => openExternalUrl(view.releaseUrl)}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 text-xs font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
          >
            <span>手动下载</span>
            <IconParentDir size={12} />
          </button>
        ) : null}

        {(view.phase === "available" || view.phase === "error") && view.latestVersion && (
          <button
            type="button"
            aria-label="忽略此版本更新提示"
            onClick={() => dismissUpdateVersion(view.latestVersion!)}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

export function SidebarUpdatePill({ fallbackVersion }: { fallbackVersion?: string }) {
  const view = useResolvedUpdateView(fallbackVersion);
  if (view.phase !== "downloading" && view.phase !== "downloaded") return null;
  const percent = Math.round(view.progress?.percent ?? 0);

  if (view.phase === "downloaded") {
    return (
      <button
        type="button"
        onClick={() => openUpdateModal()}
        className="mb-1 flex w-full items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--ok-soft)] px-2.5 py-2 text-left text-xs font-medium text-[var(--ok)] transition-colors hover:border-[var(--border-strong)] cursor-pointer"
      >
        <IconDone size={14} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">v{view.latestVersion ?? view.currentVersion} 已就绪 · 重启安装</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => openUpdateModal()}
      className="mb-1 flex w-full flex-col gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2 text-left transition-colors hover:border-[var(--border-strong)] cursor-pointer"
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--text)]">
          <IconSpinner size={12} className="shrink-0 animate-spin text-[var(--link)]" />
          <span className="truncate">正在下载{view.latestVersion ? ` v${view.latestVersion}` : "更新"}</span>
        </span>
        <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">{percent > 0 ? `${percent}%` : "…"}</span>
      </div>
      <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--panel-alt)]">
        {percent <= 0 ? (
          <div className="live-beam-track h-full w-full" />
        ) : (
          <div className="h-full rounded-full bg-[var(--link)] transition-[width] duration-200" style={{ width: `${Math.min(100, Math.max(4, percent))}%` }} />
        )}
      </div>
    </button>
  );
}

export function UpdateSettingsCard({ fallbackVersion, daemonBuildId }: { fallbackVersion?: string; daemonBuildId?: string }) {
  const raw = useUpdateState();
  const view = useResolvedUpdateView(fallbackVersion);
  const runtimeLabel = view.canAutoUpdate ? "桌面客户端" : view.isDesktopDev ? "桌面开发版" : "Web 工作台";
  const checkedLabel = formatCheckedAgo(view.checkedAt);
  const publishedDate = formatUpdateDate(view.publishedAt);
  const notesPreview = view.releaseNotes ? firstPreviewLines(view.releaseNotes) : undefined;

  const statusDetail = view.phase === "checking"
    ? "正在连接 GitHub Releases 获取最新正式版本…"
    : view.phase === "downloading"
      ? `正在下载 Tomia v${view.latestVersion ?? ""} 安装包，可继续使用工作台`
      : view.phase === "downloaded"
        ? `Tomia v${view.latestVersion ?? ""} 已下载完成，重启后自动替换生效`
        : view.phase === "installing"
          ? "正在停止本机引擎并准备重启…"
          : view.phase === "available"
          ? `发现新版本 v${view.latestVersion}${publishedDate ? ` · 发布于 ${publishedDate}` : ""}`
          : view.phase === "error"
            ? view.error ?? "无法获取更新信息"
            : view.phase === "up-to-date"
              ? `${view.latestVersion ? `当前已是最新正式版本` : "当前暂无已发布的远程版本"}${checkedLabel ? ` · 上次检查：${checkedLabel}` : ""}`
              : "启动时自动检查 GitHub Releases 最新正式版本";

  return (
    <>
      <div className="space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-center gap-4">
            <img
              src={illustration("scene-update")}
              width={56}
              height={56}
              alt=""
              className="shrink-0 select-none"
            />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-[var(--text)]">Tomia</span>
                <span className="rounded-md bg-[var(--panel-alt)] px-2 py-0.5 font-mono text-xs text-[var(--text-secondary)]">
                  v{view.currentVersion}
                </span>
                {daemonBuildId && daemonBuildId !== "dev" && (
                  <span className="rounded-md bg-[var(--panel-alt)] px-2 py-0.5 font-mono text-2xs text-[var(--muted)]">
                    {daemonBuildId}
                  </span>
                )}
                <span className="rounded-md border border-[var(--border)] px-2 py-0.5 text-2xs text-[var(--muted)]">
                  {runtimeLabel}
                </span>
                <UpdateStatusBadge phase={view.phase} errorSource={view.errorSource} />
              </div>
              <p className={`text-xs ${view.phase === "error" ? "text-[var(--err)]" : "text-[var(--muted)]"}`}>
                {statusDetail}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {view.phase === "downloaded" ? (
              <>
                <button
                  type="button"
                  onClick={() => openUpdateModal()}
                  className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  更新详情
                </button>
                <button
                  type="button"
                  onClick={() => requestInstallNow()}
                  className="h-8 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
                >
                  立即重启安装
                </button>
              </>
            ) : view.phase === "downloading" ? (
              <button
                type="button"
                onClick={() => openUpdateModal()}
                className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
              >
                查看下载进度
              </button>
            ) : view.phase === "available" ? (
              <>
                <button
                  type="button"
                  onClick={() => openUpdateModal()}
                  className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  查看更新日志
                </button>
                {view.canAutoUpdate ? (
                  <button
                    type="button"
                    onClick={() => { openUpdateModal(); void runPrimaryDownload(); }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
                  >
                    <IconDownload size={14} />
                    <span>立即下载更新</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => openExternalUrl(view.releaseUrl)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
                  >
                    <span>前往下载</span>
                    <IconParentDir size={12} />
                  </button>
                )}
              </>
            ) : (
              <>
                {view.phase === "error" && (
                  <button
                    type="button"
                    onClick={() => openExternalUrl(view.releaseUrl)}
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                  >
                    <span>前往发布页</span>
                    <IconParentDir size={12} />
                  </button>
                )}
                <button
                  type="button"
                  disabled={view.phase === "checking"}
                  onClick={() => void checkForUpdates(true)}
                  className="inline-flex h-8 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer"
                >
                  <IconRefresh size={14} className={view.phase === "checking" ? "animate-spin" : ""} />
                  <span>{view.phase === "checking" ? "检查中…" : view.phase === "error" ? "重试检查" : "检查更新"}</span>
                </button>
              </>
            )}
          </div>
        </div>

        {view.canAutoUpdate && (
          <label className="flex items-center justify-between gap-4 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-4 py-3 text-xs">
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-[var(--text)]">自动在后台下载更新</span>
              <span className="mt-0.5 block text-[var(--muted)]">发现新版本时在后台静默下载，完成后提示重启生效。</span>
            </span>
            <input
              type="checkbox"
              checked={raw.desktop?.autoDownload ?? true}
              onChange={(event) => { void setDesktopAutoDownload(event.target.checked); }}
              className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--brand)]"
            />
          </label>
        )}

        {view.phase === "downloading" && (
          <div className="rounded-lg border border-[var(--border)] bg-[var(--bg)] p-3">
            <UpdateProgressBar view={view} />
          </div>
        )}

        {(view.phase === "available" || view.phase === "downloaded") && (
          <div className="rounded-lg border border-[var(--border)] bg-[var(--panel-alt)]/55 px-4 py-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium text-[var(--text)]">
                <span className="font-mono">v{view.currentVersion} → v{view.latestVersion}</span>
                {view.releaseName && <span className="text-[var(--muted)]">· {view.releaseName}</span>}
              </div>
              <button
                type="button"
                onClick={() => openUpdateModal()}
                className="font-medium text-[var(--link)] hover:underline cursor-pointer"
              >
                查看完整说明
              </button>
            </div>
            {notesPreview && (
              <p className="mt-1.5 line-clamp-2 whitespace-pre-line text-[var(--text-secondary)]">{notesPreview}</p>
            )}
            {view.isDesktopDev && (
              <p className="mt-2 text-2xs text-[var(--muted)]">当前以源码开发模式运行，仅正式打包客户端支持应用内自动更新。</p>
            )}
          </div>
        )}
      </div>

      <div className="flex min-h-14 flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="min-w-0 flex-1">
          <div className="text-ui font-medium text-[var(--text)]">开源仓库与发布页</div>
          <div className="mt-1 text-xs text-[var(--muted)]">查看完整发布日志、离线安装包与问题反馈</div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => openExternalUrl(TOMIA_RELEASES_URL)}
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <span>GitHub Releases</span>
            <IconParentDir size={12} />
          </button>
          <button
            type="button"
            onClick={() => openExternalUrl(TOMIA_REPO_URL)}
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 font-mono text-xs text-[var(--link)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
          >
            <span>Na-Feng/tomia</span>
            <IconParentDir size={12} />
          </button>
        </div>
      </div>
    </>
  );
}

function firstPreviewLines(notes: string): string {
  return notes
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .filter(Boolean)
    .slice(0, 2)
    .join("\n");
}
