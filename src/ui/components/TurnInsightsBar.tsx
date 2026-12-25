import { useState } from "react";
import type { ImageAttachment, ThreadItemRecord, ThreadRecord } from "../../types";
import { artifactRawUrl } from "../api";
import { IconDiff, IconDone, IconFile, IconEdit } from "../icons";
import { shallowEqual, useWorkbenchSelector } from "../store";
import type { LatestTodoSnapshot, TurnFileSummary } from "../turnInsights";
import { MarkdownView, type OpenSandboxHandler, type OpenWorkspaceFile, type PreviewImageHandler } from "./MarkdownView";
import { ExecutionTraceBox } from "./ToolTimeline";
import { LiveTurnStatus } from "./LiveTurnStatus";
import { CollapseCaret, Tooltip } from "./Overlay";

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

function StepActiveDots({ animated }: { animated: boolean }) {
  return (
    <span aria-hidden="true" className="grid h-3.5 w-3.5 shrink-0 grid-cols-2 place-items-center gap-[2px] p-[2px]">
      <span className={`h-[3px] w-[3px] rounded-full bg-[var(--text)] ${animated ? "animate-pulse" : ""}`} />
      <span className={`h-[3px] w-[3px] rounded-full bg-[var(--text)]/70 ${animated ? "animate-pulse [animation-delay:180ms]" : ""}`} />
      <span className={`h-[3px] w-[3px] rounded-full bg-[var(--text)]/70 ${animated ? "animate-pulse [animation-delay:360ms]" : ""}`} />
      <span className={`h-[3px] w-[3px] rounded-full bg-[var(--text)]/45 ${animated ? "animate-pulse [animation-delay:540ms]" : ""}`} />
    </span>
  );
}

export function TurnChecklistCard({
  snapshot,
  active,
  defaultOpen,
}: {
  snapshot: LatestTodoSnapshot;
  active: boolean;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const allDone = snapshot.done >= snapshot.total;
  const percent = Math.round((snapshot.done / Math.max(1, snapshot.total)) * 100);
  if (!open) {
    return (
      <div className="min-w-0 max-w-full rounded-xl border border-[var(--border)] bg-[var(--panel)]/85 px-3.5 py-2">
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setOpen(true)}
          className="flex w-full min-w-0 items-center gap-2 text-left text-xs text-[var(--text-secondary)] transition-colors hover:text-[var(--text)] cursor-pointer"
        >
          {allDone ? (
            <IconDone size={14} className="shrink-0 text-[var(--ok)]" />
          ) : (
            <StepActiveDots animated={active} />
          )}
          <span className="shrink-0 font-medium text-[var(--text)]">
            {allDone ? "任务已完成" : "任务进度"}
          </span>
          <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">
            {snapshot.done}/{snapshot.total}
          </span>
          {!allDone && snapshot.current && (
            <span className="min-w-0 flex-1 truncate text-[var(--muted)]">{snapshot.current.content}</span>
          )}
          <span className={`${!allDone && snapshot.current ? "w-16 shrink-0" : "ml-auto w-20 shrink-0"} h-1 overflow-hidden rounded-full bg-[var(--panel-alt)]`}>
            <span
              className={`block h-full rounded-full transition-[width] duration-200 ${allDone ? "bg-[var(--ok)]" : "bg-[var(--brand)]"}`}
              style={{ width: `${percent}%` }}
            />
          </span>
          <CollapseCaret open={false} />
        </button>
      </div>
    );
  }
  return (
    <div className="min-w-0 max-w-full rounded-xl border border-[var(--border)] bg-[var(--panel)]/85 px-4 py-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={true}
          onClick={() => setOpen(false)}
          className="flex items-center gap-2 text-left text-2xs font-medium text-[var(--muted)] transition-colors hover:text-[var(--text-secondary)] cursor-pointer"
        >
          <span>{allDone ? "任务已完成" : "任务进度"}</span>
          <span className="font-mono tabular-nums">{snapshot.done}/{snapshot.total}</span>
          <CollapseCaret open={true} />
        </button>
        <span className="h-1 w-20 shrink-0 overflow-hidden rounded-full bg-[var(--panel-alt)]">
          <span
            className={`block h-full rounded-full transition-[width] duration-200 ${allDone ? "bg-[var(--ok)]" : "bg-[var(--brand)]"}`}
            style={{ width: `${percent}%` }}
          />
        </span>
      </div>
      <ul className="space-y-2">
        {snapshot.todos.map((todo, idx) => {
          const isDone = todo.status === "completed";
          const isCurrent = todo.status === "in_progress";
          return (
            <li key={`${idx}-${todo.content}`} className="flex items-start gap-2.5 text-ui leading-5">
              <span className="mt-[3px] flex shrink-0 items-center justify-center">
                {isDone ? (
                  <IconDone size={14} className={allDone ? "text-[var(--ok)]" : "text-[var(--muted)]"} />
                ) : isCurrent ? (
                  <StepActiveDots animated={active} />
                ) : (
                  <span className="h-3.5 w-3.5 rounded-full border border-[var(--border-strong)]/80" />
                )}
              </span>
              <span
                className={
                  isCurrent
                    ? "font-medium text-[var(--text)]"
                    : isDone
                      ? "text-[var(--text-secondary)]"
                      : "text-[var(--muted)]"
                }
              >
                {todo.content}
              </span>
            </li>
          );
        })}
      </ul>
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
