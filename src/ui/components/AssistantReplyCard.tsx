import type { ThreadItemRecord } from "../../types";
import { store, useWorkbenchSelector } from "../store";
import { groupAssistantRuns } from "../assistantTimeline";
import { assistantStatusMeta, type AssistantRunView } from "../assistantTimeline";
import { IconSpinner } from "../icons";
import { AssistantAvatar } from "./AssistantAvatar";
import { MarkdownView } from "./MarkdownView";

const EMPTY_ITEMS: ThreadItemRecord[] = [];

export function AssistantReplyCardForItem({ item, threadId, onOpenFile }: { item: ThreadItemRecord; threadId?: string; onOpenFile?: (file: string) => void }) {
  const items = useWorkbenchSelector((s) => (threadId ? s.itemsByThread[threadId] ?? EMPTY_ITEMS : EMPTY_ITEMS));
  const runId = (item.data.actor as { run_id?: string } | undefined)?.run_id;
  const run = groupAssistantRuns(threadId ? items : [item]).find((entry) => entry.runId === runId);
  if (!run) return null;
  return <AssistantReplyCard run={run} threadId={threadId} onOpenFile={onOpenFile} />;
}

export function AssistantReplyCard({ run, threadId, onOpenFile }: {
  run: AssistantRunView;
  threadId?: string;
  onOpenFile?: (file: string) => void;
}) {
  const meta = assistantStatusMeta(run.status);
  const toolCount = run.toolItems.length;
  const toneClass = meta.tone === "error" ? "text-[var(--err)]" : meta.tone === "waiting" ? "text-[var(--warn)]" : meta.tone === "running" ? "text-[var(--accent)]" : "text-[var(--muted)]";
  return (
    <div className="min-w-0 max-w-full space-y-2 rounded-xl border border-[var(--border)] bg-[var(--panel)] px-3 py-2.5 surface-card">
      <div className="flex flex-wrap items-center gap-2">
        <AssistantAvatar avatar={run.avatar} name={run.name} size={22} />
        <span className="text-ui font-medium text-[var(--text)]">{run.name}</span>
        {run.delegatedBy === "lead" && <span title={run.task} className="rounded-md bg-[var(--panel-alt)] px-1.5 text-2xs text-[var(--muted)]">主引擎委派</span>}
        {run.usage && <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">{Math.round(run.usage.input_tokens + run.usage.output_tokens)} tok · ${run.usage.cost_usd.toFixed(3)}</span>}
        <span className={`ml-auto flex items-center gap-1 text-xs font-medium ${toneClass}`}>
          {meta.spinning && <IconSpinner size={12} className="animate-spin" />}
          {meta.label}
        </span>
      </div>
      {run.error && <div className="rounded-lg border border-[var(--err)] px-2 py-1 text-xs text-[var(--err)]">{run.error}</div>}
      {run.text ? (
        <MarkdownView text={run.text} anchorPrefix={`assistant-${run.runId}`} threadId={threadId} onOpenFile={onOpenFile} />
      ) : (
        !run.error && <div className="text-xs text-[var(--muted)]">{meta.spinning || meta.tone === "idle" ? meta.label : "暂无输出"}</div>
      )}
      <div className="flex flex-wrap items-center gap-2 font-mono text-2xs tabular-nums text-[var(--muted)]">
        {toolCount > 0 && (
          <button type="button" onClick={() => store.openAssistantPanel(run.runId)} className="rounded-md border border-[var(--border)] px-1.5 py-0.5 transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
            调用了 {toolCount} 个工具 · 查看详情
          </button>
        )}
        {run.changedFiles.length > 0 && (
          <button type="button" onClick={() => store.showInspectorDiff()} className="rounded-md border border-[var(--border)] px-1.5 py-0.5 transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
            改动 {run.changedFiles.length} 个文件
          </button>
        )}
      </div>
    </div>
  );
}
