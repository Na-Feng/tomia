import { useState } from "react";
import type { ImageAttachment, ThreadItemRecord, ThreadRecord } from "../../types";
import { artifactRawUrl } from "../api";
import { IconDiff, IconDone, IconFile, IconModeCode, IconSend, IconSpinner, IconEdit } from "../icons";
import { dispatchComposerCommand } from "../composerBridge";
import { shallowEqual, store, useWorkbenchSelector } from "../store";
import { pushToast } from "../toast";
import { extractLatestTodos, type TurnFileSummary } from "../turnInsights";
import { MarkdownView, type OpenSandboxHandler, type OpenWorkspaceFile, type PreviewImageHandler } from "./MarkdownView";
import { ExecutionTraceBox } from "./ToolTimeline";
import { LiveTurnStatus } from "./LiveTurnStatus";
import { Collapse, CollapseCaret, Tooltip } from "./Overlay";

export function LiveExecutionTraceBox({
  items,
  cwd,
  threadId,
  includeLiveThinking,
  live,
  onOpenFile,
}: {
  items: ThreadItemRecord[];
  cwd?: string;
  threadId: string;
  includeLiveThinking?: boolean;
  live?: boolean;
  onOpenFile?: (file: string) => void;
}) {
  const hasRunning = items.some((item) => item.kind === "tool" && item.data.status === "running");
  const liveThinking = useWorkbenchSelector((s) => includeLiveThinking ? s.liveThinkingByThread[threadId] : undefined);
  const liveToolOutputByKey = useWorkbenchSelector((s) => hasRunning ? s.liveToolOutputByKey : undefined);
  const stats = useWorkbenchSelector((s) => live ? s.streamStatsByThread[threadId] : undefined);
  if (items.length === 0 && !liveThinking?.text) return null;
  return (
    <ExecutionTraceBox
      items={items}
      cwd={cwd}
      threadId={threadId}
      liveToolOutputByKey={liveToolOutputByKey}
      liveThinking={liveThinking}
      stats={stats}
      onOpenFile={onOpenFile}
    />
  );
}

export function LiveAssistantTail({
  threadId,
  onOpenFile,
  onPreviewImage,
  onOpenSandbox,
}: {
  threadId: string;
  onOpenFile: OpenWorkspaceFile;
  onPreviewImage?: PreviewImageHandler;
  onOpenSandbox?: OpenSandboxHandler;
}) {
  const liveDelta = useWorkbenchSelector((s) => s.liveDeltaByThread[threadId] ?? "");
  if (!liveDelta) return null;
  return (
    <div className="min-w-0 max-w-full">
      <MarkdownView text={liveDelta} streaming autoCollapseCode={false} onOpenFile={onOpenFile} threadId={threadId} onPreviewImage={onPreviewImage} onOpenSandbox={onOpenSandbox} />
    </div>
  );
}

export function LiveTurnFooter({ thread, items }: { thread: ThreadRecord; items: ThreadItemRecord[] }) {
  const live = useWorkbenchSelector((s) => ({
    liveDelta: s.liveDeltaByThread[thread.id] ?? "",
    stats: s.streamStatsByThread[thread.id],
    phase: s.livePhaseByThread[thread.id],
    hasLiveThinking: Boolean(s.liveThinkingByThread[thread.id]?.text),
  }), shallowEqual);
  return <LiveTurnStatus thread={thread} items={items} liveDelta={live.liveDelta} stats={live.stats} phase={live.phase} hasLiveThinking={live.hasLiveThinking} />;
}

export function AssistantImageGallery({ images, onPreviewImage }: { images: ImageAttachment[]; onPreviewImage: PreviewImageHandler }) {
  if (images.length === 0) return null;
  return (
    <div className={`mb-2 grid gap-2 ${images.length > 1 ? "grid-cols-[repeat(auto-fill,minmax(200px,1fr))]" : "grid-cols-1"}`}>
      {images.map((img) => {
        const url = artifactRawUrl(img.uri);
        return (
          <figure key={img.uri} className="group/gallery relative w-fit max-w-full overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--panel-alt)]">
            <button type="button" onClick={() => onPreviewImage(url)} className="block cursor-zoom-in">
              <img src={url} alt={img.name ?? "generated image"} className="max-h-[440px] max-w-full object-contain" />
            </button>
            <figcaption className="flex h-7 items-center justify-between gap-3 border-t border-[var(--border)] px-2 text-xs text-[var(--muted)]">
              <span className="min-w-0 truncate">{img.name ?? "生成的图片"}</span>
              <a href={url} download={img.name ?? "generated.png"} className="shrink-0 rounded-md px-1 transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)]">下载</a>
            </figcaption>
          </figure>
        );
      })}
    </div>
  );
}

export function LiveTodoDock({ items }: { items: ThreadItemRecord[] }) {
  const snapshot = extractLatestTodos(items);
  const [open, setOpen] = useState(false);
  if (!snapshot || snapshot.done >= snapshot.total) return null;
  const percent = Math.round((snapshot.done / Math.max(1, snapshot.total)) * 100);
  return (
    <div className="min-w-0 max-w-full rounded-xl border border-[var(--border-strong)] bg-[var(--panel)] px-3 py-2 surface-card">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full min-w-0 items-center gap-2 text-left text-xs text-[var(--text-secondary)] transition-colors hover:text-[var(--text)] cursor-pointer"
      >
        <IconSpinner size={12} className="shrink-0 animate-spin text-[var(--link)]" />
        <span className="shrink-0 font-medium text-[var(--text)]">计划进度</span>
        <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">{snapshot.done}/{snapshot.total}</span>
        {snapshot.current && <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">{snapshot.current.content}</span>}
        <span className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-[var(--panel-alt)]">
          <span className="block h-full rounded-full bg-[var(--brand)] transition-[width] duration-200" style={{ width: `${percent}%` }} />
        </span>
        <CollapseCaret open={open} />
      </button>
      <Collapse open={open}>
        <div className="mt-2 space-y-1 border-t border-[var(--border)] pt-2">
          {snapshot.todos.map((todo, idx) => (
            <div key={`${idx}-${todo.content}`} className="flex items-start gap-2 text-xs">
              {todo.status === "completed" ? (
                <IconDone size={12} className="mt-1 shrink-0 text-[var(--ok)]" />
              ) : todo.status === "in_progress" ? (
                <IconSpinner size={12} className="mt-1 shrink-0 animate-spin text-[var(--link)]" />
              ) : (
                <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--border-strong)]" />
              )}
              <span className={todo.status === "completed" ? "line-through text-[var(--muted)]" : todo.status === "in_progress" ? "font-medium text-[var(--text)]" : "text-[var(--text-secondary)]"}>
                {todo.content}
              </span>
            </div>
          ))}
        </div>
      </Collapse>
    </div>
  );
}

export function TurnChangesStrip({
  files,
  onOpenFile,
  onOpenDiff,
}: {
  files: TurnFileSummary[];
  onOpenFile: (path: string) => void;
  onOpenDiff: () => void;
}) {
  if (files.length === 0) return null;
  const totalAdd = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDel = files.reduce((sum, f) => sum + f.deletions, 0);
  return (
    <div className="min-w-0 max-w-full rounded-xl border border-[var(--border)] bg-[var(--panel)]/85 px-3 py-2 space-y-2 surface-card">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="flex min-w-0 items-center gap-2 text-[var(--text-secondary)]">
          <IconEdit size={12} className="shrink-0 text-[var(--muted)]" />
          <span className="font-medium text-[var(--text)]">本轮改动 {files.length} 个文件</span>
          {(totalAdd > 0 || totalDel > 0) && (
            <span className="font-mono text-2xs tabular-nums">
              {totalAdd > 0 && <span className="text-[var(--ok)] mr-1">+{totalAdd}</span>}
              {totalDel > 0 && <span className="text-[var(--err)]">-{totalDel}</span>}
            </span>
          )}
        </span>
        <button
          type="button"
          onClick={onOpenDiff}
          className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
        >
          <IconDiff size={12} />
          <span>查看变更面板</span>
        </button>
      </div>
      <div className="flex flex-wrap gap-2">
        {files.map((file) => (
          <Tooltip key={file.path} content={`点击查看 ${file.path} 的 Diff 或文件内容`}>
            <button
              type="button"
              onClick={() => onOpenFile(file.path)}
              className="inline-flex h-6 max-w-64 items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--panel-alt)]/75 px-2 font-mono text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconFile size={12} className="shrink-0 text-[var(--muted)]" />
              <span className="truncate">{file.path}</span>
              {file.additions > 0 && <span className="shrink-0 text-2xs tabular-nums text-[var(--ok)]">+{file.additions}</span>}
              {file.deletions > 0 && <span className="shrink-0 text-2xs tabular-nums text-[var(--err)]">-{file.deletions}</span>}
            </button>
          </Tooltip>
        ))}
      </div>
    </div>
  );
}

export function PlanExecuteBar({ thread }: { thread: ThreadRecord }) {
  const [busy, setBusy] = useState(false);

  async function executeNow() {
    if (busy) return;
    setBusy(true);
    try {
      await store.setThreadInteractionMode(thread.id, "code");
      await store.sendMessage(thread.id, "请按上述方案开始实施。", []);
      pushToast("已切换编码模式并开始执行方案", "ok");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(false);
    }
  }

  async function switchAndTweak() {
    if (busy) return;
    setBusy(true);
    try {
      await store.setThreadInteractionMode(thread.id, "code");
      dispatchComposerCommand({ type: "insert", text: "请按上述方案实施，补充要求：", replace: false });
      pushToast("已切换至编码模式", "info");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-strong)] bg-[var(--panel)] px-3 py-2 surface-card">
      <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--text-secondary)]">
        <IconModeCode size={14} className="shrink-0 text-[var(--link)]" />
        <span className="truncate">方案分析完成，可一键切回编码模式实施</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void switchAndTweak()}
          className="h-7 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer"
        >
          切换编码并补充
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void executeNow()}
          className="flex h-7 items-center gap-1 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 hover:opacity-95 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
        >
          <IconSend size={12} />
          <span>{busy ? "启动中…" : "切换编码并执行"}</span>
        </button>
      </div>
    </div>
  );
}
