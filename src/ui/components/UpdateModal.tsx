import { IconClose, IconDone, IconDownload, IconParentDir, IconRefresh, IconWarning } from "../icons";
import { illustration } from "../mascotAssets";
import { openExternalUrl } from "../desktop";
import {
  beginInstallConfirm, cancelInstallConfirm, checkForUpdates, closeUpdateModal, dismissUpdateVersion, formatCheckedAgo,
  formatUpdateDate, useUpdateState,
} from "../update";
import { Dialog } from "./Overlay";
import { MarkdownView } from "./MarkdownView";
import {
  getActiveWorkCount, runInstallNow, runPrimaryDownload, UpdateProgressBar, UpdateStatusBadge, useResolvedUpdateView,
} from "./UpdateBanner";

export function UpdateModal({ fallbackVersion }: { fallbackVersion?: string }) {
  const raw = useUpdateState();
  const view = useResolvedUpdateView(fallbackVersion);
  const publishedDate = formatUpdateDate(view.publishedAt);
  const checkedAgo = formatCheckedAgo(view.checkedAt);
  const runtimeLabel = view.canAutoUpdate ? "桌面客户端" : view.isDesktopDev ? "桌面开发版" : "Web 工作台";
  const showReleaseBox = Boolean(view.releaseNotes) || view.phase === "available" || view.phase === "downloading" || view.phase === "downloaded" || view.phase === "installing";
  const activeWorkCount = raw.installConfirm ? getActiveWorkCount() : 0;

  const title = view.phase === "downloaded"
    ? `Tomia v${view.latestVersion ?? view.currentVersion} 已准备就绪`
    : view.phase === "installing"
      ? "正在停止引擎并准备重启…"
      : view.phase === "downloading"
      ? `正在下载 Tomia${view.latestVersion ? ` v${view.latestVersion}` : ""}`
      : view.phase === "available"
        ? `Tomia v${view.latestVersion} 现已发布`
        : view.phase === "checking"
          ? "正在检查更新…"
          : view.phase === "error"
            ? view.errorSource === "desktop" ? "应用内更新遇到问题" : "检查更新失败"
            : view.phase === "up-to-date"
              ? "当前已是最新版本"
              : "版本与更新";

  function handleRetry() {
    if (view.errorSource === "desktop" && view.canAutoUpdate && view.latestVersion) {
      void runPrimaryDownload();
    } else {
      void checkForUpdates(true);
    }
  }

  return (
    <Dialog open={raw.modalOpen} onClose={closeUpdateModal} label="版本与更新" size="md" overlayClassName="bg-black/45">
      <div className="overflow-hidden rounded-2xl border border-[var(--border-strong)] surface-popover">
        <div className="relative border-b border-[var(--border)] bg-[var(--panel-alt)]/55 px-6 py-5">
          <button
            type="button"
            aria-label="关闭更新窗口"
            onClick={closeUpdateModal}
            className="absolute top-4 right-4 flex h-7 w-7 items-center justify-center rounded-lg text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={14} />
          </button>

          <div className="flex items-center gap-4 pr-8">
            <img
              src={illustration("scene-update")}
              width={72}
              height={72}
              alt=""
              className="shrink-0 select-none"
            />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <UpdateStatusBadge phase={view.phase} errorSource={view.errorSource} />
                {publishedDate && (view.phase === "available" || view.phase === "downloading" || view.phase === "downloaded") && (
                  <span className="font-mono text-2xs text-[var(--muted)]">发布于 {publishedDate}</span>
                )}
              </div>
              <h2 className="text-base font-semibold tracking-tight text-[var(--text)]">{title}</h2>
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs text-[var(--text-secondary)]">
                <span className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 py-0.5">v{view.currentVersion}</span>
                {view.latestVersion && view.latestVersion !== view.currentVersion && (
                  <>
                    <span className="text-[var(--muted)]">→</span>
                    <span className="rounded-md bg-[var(--brand)] px-2 py-0.5 font-medium text-[var(--on-solid)]">v{view.latestVersion}</span>
                  </>
                )}
                <span className="ml-1 font-sans text-2xs text-[var(--muted)]">{runtimeLabel}</span>
              </div>
            </div>
          </div>
        </div>

        <div className="space-y-4 px-6 py-5">
          {raw.installConfirm && (
            <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--warn-soft,var(--panel-alt))] px-4 py-3 text-xs">
              <div className="flex items-start gap-2.5">
                <IconWarning size={16} className="mt-0.5 shrink-0 text-[var(--warn,#9A6310)]" />
                <div className="space-y-0.5">
                  <div className="font-medium text-[var(--text)]">当前有 {activeWorkCount} 个任务正在运行</div>
                  <div className="text-[var(--text-secondary)]">重启安装将中断正在执行的 Agent 会话或流水线任务。</div>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => { cancelInstallConfirm(); closeUpdateModal(); }}
                  className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  稍后（退出时自动安装）
                </button>
                <button
                  type="button"
                  onClick={() => { cancelInstallConfirm(); void runInstallNow(); }}
                  className="h-8 rounded-lg bg-[var(--brand)] px-3.5 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
                >
                  仍然重启安装
                </button>
              </div>
            </div>
          )}

          {view.phase === "checking" && (
            <div className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] p-4">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--panel-alt)]">
                <div className="live-beam-track h-full w-full" />
              </div>
              <p className="text-xs text-[var(--muted)]">正在查询 GitHub Releases 最新正式版本…</p>
            </div>
          )}

          {view.phase === "downloading" && (
            <div className="space-y-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg)] p-4">
              <UpdateProgressBar view={view} />
              <p className="text-xs text-[var(--muted)]">下载会在后台持续进行，你可以先关闭此窗口继续工作，完成后会自动提示重启安装。</p>
            </div>
          )}

          {view.phase === "downloaded" && (
            <div className="flex items-start gap-2.5 rounded-xl border border-[var(--border)] bg-[var(--ok-soft)] px-4 py-3 text-xs text-[var(--ok)]">
              <IconDone size={16} className="mt-0.5 shrink-0" />
              <div className="space-y-0.5">
                <div className="font-medium">安装包已下载并校验完成</div>
                <div className="text-[var(--text-secondary)]">重启 Tomia 后将自动完成替换，当前会话与本地配置均会保留。</div>
              </div>
            </div>
          )}

          {view.phase === "error" && (
            <div className="flex items-start gap-2.5 rounded-xl border border-[var(--border)] bg-[var(--err-soft)] px-4 py-3 text-xs">
              <IconWarning size={16} className="mt-0.5 shrink-0 text-[var(--err)]" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="break-words font-medium text-[var(--err)]">{view.error ?? "无法完成更新操作"}</div>
                <div className="text-[var(--text-secondary)]">
                  {view.errorSource === "desktop"
                    ? "若当前为未签名安装包或网络受限，可直接前往 GitHub Releases 手动下载安装。"
                    : "请检查网络连接或代理配置后重试，也可以直接前往 GitHub Releases 查看最新版本。"}
                </div>
              </div>
            </div>
          )}

          {view.isDesktopDev && view.phase !== "checking" && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--panel-alt)]/60 px-4 py-2.5 text-xs text-[var(--muted)]">
              当前从源码开发模式运行，仅正式打包客户端支持应用内自动下载与重启安装。
            </div>
          )}

          {showReleaseBox ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-[var(--text-secondary)]">
                  更新日志{view.releaseName ? ` · ${view.releaseName}` : ""}
                </span>
                <button
                  type="button"
                  onClick={() => openExternalUrl(view.releaseUrl)}
                  className="inline-flex items-center gap-1 text-[var(--link)] hover:underline cursor-pointer"
                >
                  <span>在 GitHub 查看</span>
                  <IconParentDir size={12} />
                </button>
              </div>
              <div className="max-h-56 overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--bg)] px-4 py-3 text-xs leading-relaxed text-[var(--text-secondary)]">
                {view.releaseNotes ? (
                  <MarkdownView text={view.releaseNotes} />
                ) : (
                  <p className="text-[var(--muted)]">该版本未附带更新摘要，可前往 GitHub Releases 查看完整变更记录与校验和。</p>
                )}
              </div>
            </div>
          ) : view.phase === "up-to-date" ? (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--bg)] px-4 py-3 text-xs text-[var(--text-secondary)]">
              {view.latestVersion
                ? `Tomia v${view.currentVersion} 已是 GitHub Releases 上的最新正式版本。`
                : `当前运行 Tomia v${view.currentVersion}，远程仓库暂无更新的正式版本。`}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] bg-[var(--panel-alt)]/35 px-6 py-3.5">
          <div className="flex items-center gap-3 text-2xs text-[var(--muted)]">
            {view.phase === "available" && view.latestVersion ? (
              <button
                type="button"
                onClick={() => { dismissUpdateVersion(view.latestVersion!); closeUpdateModal(); }}
                className="transition-colors hover:text-[var(--text)] cursor-pointer"
              >
                跳过此版本
              </button>
            ) : checkedAgo ? (
              <span>上次检查：{checkedAgo}</span>
            ) : (
              <span>更新源：GitHub Releases</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {view.phase === "installing" ? (
              <button
                type="button"
                disabled
                className="h-8 rounded-lg bg-[var(--brand)] px-3.5 text-xs font-medium text-[var(--on-solid)] opacity-60"
              >
                正在重启安装…
              </button>
            ) : view.phase === "downloaded" ? (
              <>
                <button
                  type="button"
                  onClick={closeUpdateModal}
                  className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  稍后重启
                </button>
                <button
                  type="button"
                  onClick={() => { if (getActiveWorkCount() > 0) beginInstallConfirm(); else void runInstallNow(); }}
                  className="h-8 rounded-lg bg-[var(--brand)] px-3.5 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
                >
                  立即重启并安装
                </button>
              </>
            ) : view.phase === "downloading" ? (
              <button
                type="button"
                onClick={closeUpdateModal}
                className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3.5 text-xs font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
              >
                后台继续下载
              </button>
            ) : view.phase === "available" ? (
              view.canAutoUpdate ? (
                <>
                  <button
                    type="button"
                    onClick={() => openExternalUrl(view.releaseUrl)}
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                  >
                    <span>前往发布页</span>
                    <IconParentDir size={12} />
                  </button>
                  <button
                    type="button"
                    onClick={() => void runPrimaryDownload()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--brand)] px-3.5 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
                  >
                    <IconDownload size={14} />
                    <span>立即下载更新</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={closeUpdateModal}
                    className="h-8 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                  >
                    稍后
                  </button>
                  <button
                    type="button"
                    onClick={() => openExternalUrl(view.releaseUrl)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--brand)] px-3.5 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
                  >
                    <span>前往 GitHub 下载</span>
                    <IconParentDir size={12} />
                  </button>
                </>
              )
            ) : view.phase === "error" ? (
              <>
                <button
                  type="button"
                  onClick={() => openExternalUrl(view.releaseUrl)}
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  <span>前往发布页</span>
                  <IconParentDir size={12} />
                </button>
                <button
                  type="button"
                  onClick={handleRetry}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--brand)] px-3.5 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
                >
                  <IconRefresh size={14} />
                  <span>{view.errorSource === "desktop" && view.canAutoUpdate && view.latestVersion ? "重新下载" : "重试检查"}</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={view.phase === "checking"}
                  onClick={() => void checkForUpdates(true)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer"
                >
                  <IconRefresh size={14} className={view.phase === "checking" ? "animate-spin" : ""} />
                  <span>{view.phase === "checking" ? "检查中…" : "重新检查"}</span>
                </button>
                <button
                  type="button"
                  onClick={closeUpdateModal}
                  className="h-8 rounded-lg bg-[var(--brand)] px-3.5 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
                >
                  知道了
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
