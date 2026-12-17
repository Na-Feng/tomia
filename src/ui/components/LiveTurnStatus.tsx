import type { ThreadItemRecord, ThreadRecord } from "../../types";
import { formatLiveRetryStatus, type LivePhaseState } from "../../turn-status";
import { classifyTool } from "../../tool-meta";
import { TomiaMascot } from "./TomiaMascot";
import { illustration, type IllustrationKey } from "../mascotAssets";
import { formatLiveElapsed } from "../formatUtils";
import type { StreamStats } from "../store";
import { useNowTick } from "../store";
import { assistantWorkLabel, groupAssistantRuns } from "../assistantTimeline";
import { resolvePendingApprovalQueue } from "../timelineUtils";

function netElapsedMs(stats: StreamStats | undefined, now: number, fallbackCreatedAt: string | undefined): number {
  if (stats) {
    const paused = stats.pausedMs + (stats.pauseStartedAt === undefined ? 0 : now - stats.pauseStartedAt);
    return Math.max(0, now - stats.startedAt - paused);
  }
  const fallback = fallbackCreatedAt ? Date.parse(fallbackCreatedAt) : Number.NaN;
  return Number.isFinite(fallback) ? Math.max(0, now - fallback) : 0;
}

export function LiveTurnStatus({ thread, items, liveDelta, stats, phase }: { thread: ThreadRecord; items: ThreadItemRecord[]; liveDelta: string; stats: StreamStats | undefined; phase?: LivePhaseState }) {
  const waiting = thread.status === "WAITING_APPROVAL" || thread.status === "WAITING_INPUT";
  const retrying = phase?.phase === "retrying" || phase?.phase === "rate_limited";
  const showElapsed = Boolean(stats) || thread.status === "RUNNING" || waiting;
  const now = useNowTick((showElapsed && !waiting) || retrying, 1000);
  const lastUser = [...items].reverse().find((row) => row.kind === "user");
  const elapsed = showElapsed ? formatLiveElapsed(netElapsedMs(stats, now, lastUser?.created_at)) : "";

  if (waiting) {
    const pendingQueue = resolvePendingApprovalQueue(items);
    const approvalId = pendingQueue.activeId ?? "";
    const pendingCount = pendingQueue.pendingItems.length;
    const waitingQuestion = pendingQueue.activeItem ? pendingQueue.activeItem.data.kind === "question" : thread.status === "WAITING_INPUT";
    return (
      <button
        type="button"
        onClick={() => document.getElementById(`approval-${approvalId}`)?.scrollIntoView({ behavior: "smooth", block: "center" })}
        className="flex min-h-10 w-full items-center gap-2 rounded-xl border border-[var(--warn)]/25 bg-[var(--warn-soft)]/65 px-3 py-2 text-ui text-[var(--warn)] surface-card transition-colors hover:bg-[var(--warn-soft)] cursor-pointer"
      >
        <TomiaMascot name={waitingQuestion ? "thinking-talk" : "waiting"} size={26} />
        <span className="min-w-0 flex-1 truncate text-left">
          {waitingQuestion ? "等待你的回答" : "等待你的审批"}{pendingCount > 1 ? `（共 ${pendingCount} 项）` : ""}
        </span>
        <span className="shrink-0 font-mono text-2xs tabular-nums">{elapsed}</span>
      </button>
    );
  }

  if (retrying && phase && !liveDelta) {
    const retryView = formatLiveRetryStatus(phase, now);
    return (
      <div className="flex min-h-10 items-center gap-3 rounded-xl border border-[var(--warn)]/30 bg-[var(--warn-soft)]/65 px-3 py-2 text-ui text-[var(--warn)] surface-card">
        <TomiaMascot name="alert" size={26} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{retryView.title}</div>
          {retryView.detail ? (
            <div className="truncate text-xs opacity-80" title={retryView.detail}>{retryView.detail}</div>
          ) : null}
        </div>
        {showElapsed && (
          <span className="shrink-0 rounded-md bg-[var(--panel)]/70 px-2 py-1 font-mono text-2xs tabular-nums text-[var(--warn)]">
            {elapsed}
          </span>
        )}
      </div>
    );
  }

  const assistantLabel = assistantWorkLabel(groupAssistantRuns(items));
  const runningTool = assistantLabel ? undefined : [...items].reverse().find((row) => row.kind === "tool" && row.data.status === "running" && !row.data.actor);
  let toolStatus: string | undefined;
  if (runningTool) {
    const name = String(runningTool.data.name ?? "");
    const category = typeof runningTool.data.category === "string" ? runningTool.data.category : classifyTool(name);
    const target = String(runningTool.data.command ?? runningTool.data.file_path ?? runningTool.data.pattern ?? runningTool.data.summary ?? name);
    if (category === "shell") toolStatus = `正在执行 ${target}…`;
    else if (category === "edit") toolStatus = `正在编辑 ${target}…`;
    else if (category === "read") toolStatus = `正在查阅 ${target}…`;
    else if (category === "search") toolStatus = `正在搜索 ${target}…`;
    else if (category === "todo") toolStatus = "正在更新任务进度…";
    else if (category === "image") toolStatus = /list_image_models\b/i.test(name) ? "正在查询生图模型…" : "正在生成图片…";
    else toolStatus = `正在执行 ${target}…`;
  }
  const phaseKind = phase?.phase;
  const status = liveDelta ? "生成回复…" : assistantLabel ?? toolStatus ?? (phaseKind === "starting" ? "启动引擎会话…" : phaseKind === "generating_image" ? "正在生成图片…" : phaseKind === "compacting" ? "正在压缩上下文…" : "思考中…");
  const toolCategory = runningTool ? (typeof runningTool.data.category === "string" ? runningTool.data.category : classifyTool(String(runningTool.data.name ?? ""))) : undefined;
  const mascot: IllustrationKey = liveDelta
    ? "state-coding"
    : runningTool
      ? toolCategory === "image" ? "state-loading" : toolCategory === "read" || toolCategory === "search" ? "state-thinking" : "state-coding"
      : phaseKind === "starting" || phaseKind === "compacting" || phaseKind === "generating_image"
        ? "state-loading"
        : "state-thinking";
  const rate = stats?.liveTokensPerSec ?? 0;
  return (
    <div className="flex min-h-10 items-center gap-3 rounded-xl border border-[var(--border)] bg-[var(--panel)] px-3 py-2 text-ui surface-card">
      <img src={illustration(mascot)} width={26} height={26} alt="" className="shrink-0 select-none" />
      <span className="min-w-0 flex-1 truncate shimmer-text font-medium">{status}</span>
      {showElapsed && (
        <span className="shrink-0 rounded-md bg-[var(--panel-alt)] px-2 py-1 font-mono text-2xs tabular-nums text-[var(--muted)]">
          {rate > 0 ? `${rate.toFixed(1)} tok/s · ` : ""}{elapsed}
        </span>
      )}
    </div>
  );
}

