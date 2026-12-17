import { Suspense, lazy, useRef, useState } from "react";
import { IconRefresh, IconRetry } from "../icons";
import type { ThreadItemRecord, ThreadRecord } from "../../types";
import { CONSECUTIVE_ERROR_SUGGEST_THRESHOLD } from "../../turn-status";
import type { ModelSelection } from "./ModelSelector";
import { store, useWorkbenchSelector } from "../store";
import { Popover } from "./Overlay";
import { TomiaMascot } from "./TomiaMascot";
import { isTurnActive } from "./ComposerStatus";
const FusionDelegateCard = lazy(() => import("./FusionDelegateCard").then((m) => ({ default: m.FusionDelegateCard })));
const ModelSelector = lazy(() => import("./ModelSelector").then((m) => ({ default: m.ModelSelector })));

function SwitchModelRetryButton({ thread, onError, highlight = false }: { thread: ThreadRecord; onError: (message: string) => void; highlight?: boolean }) {
  const discovery = useWorkbenchSelector((s) => s.discovery);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const value: ModelSelection = {
    engine: thread.engine,
    provider_source: thread.provider_source ?? "native",
    ...(thread.provider_id ? { provider_id: thread.provider_id } : {}),
    ...(thread.magpie_base_url ? { magpie_base_url: thread.magpie_base_url } : {}),
    ...(thread.model ? { model: thread.model } : {}),
    ...(thread.effort ? { effort: thread.effort } : {}),
  };
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex h-7 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition-colors cursor-pointer ${
          highlight
            ? "border-[var(--warn)]/45 bg-[var(--warn-soft)] text-[var(--warn)] hover:bg-[var(--warn-soft)]/90"
            : "border-[var(--border-strong)] bg-[var(--panel)] text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"
        }`}
      >
        <IconRefresh size={12} />
        <span>换模型续跑</span>
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} side="top" className="w-112 max-w-[calc(100vw-32px)] p-3 flex flex-col overflow-hidden">
        {open ? (
          <Suspense fallback={null}>
            <ModelSelector
              value={value}
              discovery={discovery}
              onChange={(next) => {
                void store.switchModelAndRetry(thread.id, next).catch((err: unknown) => onError(err instanceof Error ? err.message : String(err)));
              }}
              onSelectComplete={() => setOpen(false)}
            />
          </Suspense>
        ) : null}
      </Popover>
    </>
  );
}

export function NoticeRow({
  item,
  thread,
  expandedNotice,
  onToggleExpanded,
  actionError,
  setActionError,
  runAction,
  onRetry,
}: {
  item: ThreadItemRecord;
  thread?: ThreadRecord;
  expandedNotice: boolean;
  onToggleExpanded: () => void;
  actionError: string | null;
  setActionError: (message: string | null) => void;
  runAction: (action: () => Promise<void>) => Promise<void>;
  onRetry?: () => Promise<void>;
}) {
  const noticeKind = String(item.data.kind ?? "info");
  const isErr = noticeKind === "error" || noticeKind === "conflict";

  if (noticeKind === "fusion_delegation") {
    return (
      <Suspense fallback={null}>
        <FusionDelegateCard item={item} />
      </Suspense>
    );
  }

  if (noticeKind === "handoff" || (noticeKind === "compacted" && item.data.detail)) {
    const stats = item.data.stats as { turns?: number; changed_files?: number; pending_todos?: number } | undefined;
    const detail = String(item.data.detail ?? "");
    const artifactUri = typeof item.data.artifact_uri === "string" ? item.data.artifact_uri : undefined;
    const head = noticeKind === "compacted"
      ? "已压缩上下文 · 展开摘要"
      : ["已交接上下文", stats?.turns !== undefined ? `${stats.turns} 轮对话` : "", stats?.changed_files !== undefined ? `${stats.changed_files} 个变更文件` : "", stats?.pending_todos ? `${stats.pending_todos} 条待办` : ""].filter(Boolean).join(" · ");
    return (
      <div className="min-w-0 max-w-full rounded-xl border border-[var(--border)] bg-[var(--panel)] px-3 py-2 text-ui text-[var(--muted)] surface-card">
        <button
          type="button"
          aria-expanded={expandedNotice}
          onClick={onToggleExpanded}
          className="flex min-h-6 w-full items-center gap-2 text-left text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text)] cursor-pointer"
        >
          <IconRefresh size={12} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">{head}</span>
          <span className="shrink-0 text-2xs font-mono tabular-nums text-[var(--muted)]">{expandedNotice ? "收起" : "详情"}</span>
        </button>
        {expandedNotice ? (
          <div className="mt-2 whitespace-pre-wrap break-words border-t border-[var(--border)] pt-2 font-mono text-2xs text-[var(--muted)]">
            {detail || String(item.data.message ?? "")}
            {artifactUri ? `\n完整 transcript：${artifactUri}` : ""}
          </div>
        ) : null}
      </div>
    );
  }

  const retryAttempts = typeof item.data.retry_attempts === "number" ? item.data.retry_attempts : 0;
  const consecutiveErrors = typeof item.data.consecutive_errors === "number" ? item.data.consecutive_errors : 0;
  const errorModel = typeof item.data.model === "string" && item.data.model
    ? item.data.model
    : (typeof item.data.engine === "string" && item.data.engine ? item.data.engine : undefined);
  const repeatedFailure = noticeKind === "error" && consecutiveErrors >= CONSECUTIVE_ERROR_SUGGEST_THRESHOLD;

  const noticeBody = (
    <>
      <div>{String(item.data.message ?? "")}</div>
      {noticeKind === "error" && (retryAttempts > 0 || repeatedFailure) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
          {retryAttempts > 0 && (
            <span className="inline-flex items-center rounded-md border border-[var(--warn)]/30 bg-[var(--warn-soft)]/70 px-1.5 py-0.5 font-mono text-2xs text-[var(--warn)]">
              引擎已自动重试 {retryAttempts} 次
            </span>
          )}
          {repeatedFailure && (
            <span className="rounded-md border border-[var(--warn)]/30 bg-[var(--warn-soft)]/60 px-2 py-0.5 text-[var(--warn)]">
              当前模型{errorModel ? `（${errorModel}）` : ""}已连续失败 {consecutiveErrors} 次，建议切换模型续跑或检查接口配额。
            </span>
          )}
        </div>
      )}
      {noticeKind === "error" && (onRetry || (thread && !isTurnActive(thread))) && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {onRetry && (
            <button
              type="button"
              onClick={() => void runAction(onRetry)}
              className="flex h-7 items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconRetry size={12} />
              <span>重试本轮</span>
            </button>
          )}
          {thread && !isTurnActive(thread) && <SwitchModelRetryButton thread={thread} onError={setActionError} highlight={repeatedFailure} />}
        </div>
      )}
      {noticeKind === "queued_recovered" && thread && !isTurnActive(thread) && (
        <button
          type="button"
          onClick={() => void runAction(() => store.resumeQueuedMessages(thread.id))}
          className="mt-2 flex h-7 items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-2 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
        >
          <IconRetry size={12} />
          <span>继续发送队列</span>
        </button>
      )}
      {actionError && <div className="mt-1 text-xs text-[var(--err)]">{actionError}</div>}
    </>
  );
  if (isErr) {
    return (
      <div className="min-w-0 max-w-full break-words px-1 py-1 text-ui whitespace-pre-wrap text-[var(--err)]">
        <div className="flex items-start gap-2">
          <TomiaMascot name="alert" size={18} className="mt-1" />
          <div className="min-w-0 flex-1">{noticeBody}</div>
        </div>
      </div>
    );
  }
  return (
    <div className="min-w-0 max-w-full break-words rounded-xl px-3 py-2 text-ui whitespace-pre-wrap surface-card border border-[var(--border)] bg-[var(--panel)] text-[var(--muted)]">
      {noticeBody}
    </div>
  );
}
