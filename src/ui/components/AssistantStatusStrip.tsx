import { useMemo } from "react";
import type { ThreadItemRecord } from "../../types";
import { store, useWorkbenchSelector } from "../store";
import { activeAssistantRuns, assistantRunCurrentAction, assistantStatusMeta, groupAssistantRuns } from "../assistantTimeline";
import { IconSpinner } from "../icons";
import { AssistantAvatar } from "./AssistantAvatar";

const EMPTY_ITEMS: ThreadItemRecord[] = [];

export function AssistantStatusStrip({ threadId }: { threadId?: string }) {
  const items = useWorkbenchSelector((s) => (threadId ? s.itemsByThread[threadId] ?? EMPTY_ITEMS : EMPTY_ITEMS));
  const runs = useMemo(() => groupAssistantRuns(items), [items]);
  const inspectorTab = useWorkbenchSelector((s) => s.inspector.tab);
  const inspectorOpen = useWorkbenchSelector((s) => s.inspector.open);
  const active = activeAssistantRuns(runs);
  if (active.length === 0) return null;
  if (inspectorOpen && inspectorTab === "assistants") return null;
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] px-2.5 py-1.5">
      {active.map((run) => {
        const meta = assistantStatusMeta(run.status);
        return (
          <button
            key={run.runId}
            type="button"
            onClick={() => store.openAssistantPanel(run.runId)}
            title={`${run.name} · ${assistantRunCurrentAction(run)}`}
            className="flex items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <AssistantAvatar avatar={run.avatar} name={run.name} size={20} ring={meta.tone} />
            <span className="max-w-40 truncate">{run.name}</span>
            {meta.spinning && <IconSpinner size={12} className="animate-spin text-[var(--accent)]" />}
          </button>
        );
      })}
      <button
        type="button"
        onClick={() => void store.interruptThread(threadId!)}
        className="ml-auto rounded-lg px-2 py-0.5 text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--err)] cursor-pointer"
      >
        全部停止
      </button>
    </div>
  );
}
