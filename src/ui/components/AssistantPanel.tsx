import { useState } from "react";
import type { ThreadItemRecord } from "../../types";
import { rpc } from "../api";
import { store, useWorkbenchSelector } from "../store";
import { activeAssistantRuns, assistantStatusMeta, groupAssistantRuns, isActiveAssistantStatus } from "../assistantTimeline";
import { IconSpinner } from "../icons";
import { AssistantAvatar } from "./AssistantAvatar";
import { MascotEmpty } from "./TomiaMascot";
import { ToolTimelineRow } from "./ToolTimeline";

const EMPTY_ITEMS: ThreadItemRecord[] = [];
const BUTTON = "h-7 rounded-lg border border-[var(--border-strong)] px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] disabled:opacity-40 cursor-pointer";

export function AssistantPanel() {
  const threadId = useWorkbenchSelector((s) => s.activeThreadId, Object.is);
  const items = useWorkbenchSelector((s) => (s.activeThreadId ? s.itemsByThread[s.activeThreadId] ?? EMPTY_ITEMS : EMPTY_ITEMS));
  const cwd = useWorkbenchSelector((s) => s.threads.find((t) => t.id === s.activeThreadId)?.cwd);
  const focus = useWorkbenchSelector((s) => s.inspector.focusAssistantRunId);
  const [toggle, setToggle] = useState<{ focus?: string; id: string | null }>({ focus, id: focus ?? null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!threadId) return <div className="p-4 text-xs text-[var(--muted)]">未选择会话</div>;
  const runs = groupAssistantRuns(items).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const active = activeAssistantRuns(runs);
  const skippable = runs.find((run) => run.status === "skipped");
  const expanded = toggle.focus === focus ? toggle.id : focus ?? null;

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (err) { setError(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  }

  if (runs.length === 0) return <MascotEmpty name="scene-team" size={80} title="本会话还没有助手运行" description="在输入框用「助手」唤起一个或多个助手。" className="p-4" />;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {error && <div className="mx-2 mt-2 rounded-lg border border-[var(--err)] px-2 py-1 text-xs text-[var(--err)]">{error}</div>}
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {runs.map((run) => {
          const meta = assistantStatusMeta(run.status);
          const open = expanded === run.runId;
          const running = isActiveAssistantStatus(run.status);
          return (
            <div key={run.runId} className="mb-2 rounded-xl border border-[var(--border)] bg-[var(--panel)]">
              <div className="flex items-center gap-1 pr-1.5">
                <button type="button" aria-expanded={open} onClick={() => setToggle({ focus, id: open ? null : run.runId })} className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-2 text-left cursor-pointer">
                  <AssistantAvatar avatar={run.avatar} name={run.name} size={22} ring={meta.tone} />
                  <span className="min-w-0 flex-1 truncate text-ui font-medium text-[var(--text)]">{run.name}{run.delegatedBy === "lead" && <span className="ml-1.5 text-2xs font-normal text-[var(--muted)]">主引擎委派</span>}</span>
                  <span className={`flex items-center gap-1 text-xs ${meta.tone === "error" ? "text-[var(--err)]" : "text-[var(--muted)]"}`}>
                    {meta.spinning && <IconSpinner size={12} className="animate-spin" />}
                    {meta.label}
                  </span>
                </button>
                {running && (
                  <button type="button" disabled={busy} aria-label={`停止 ${run.name}`} onClick={() => void act(() => rpc("assistant.run.interrupt", { thread_id: threadId, run_id: run.runId }))} className="h-6 rounded-md px-1.5 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--err)] disabled:opacity-40 cursor-pointer">停止</button>
                )}
              </div>
              {open && (
                <div className="space-y-1.5 border-t border-[var(--border)] px-2.5 py-2">
                  {run.task && <div className="line-clamp-3 whitespace-pre-wrap text-xs text-[var(--text-secondary)]">{run.delegatedBy === "lead" ? "委派简报" : "任务"}：{run.task}</div>}
                  {run.error && <div className="text-xs text-[var(--err)]">{run.error}</div>}
                  {run.usage && <div className="font-mono text-2xs tabular-nums text-[var(--muted)]">{Math.round(run.usage.duration_ms / 1000)}s · {Math.round(run.usage.input_tokens + run.usage.output_tokens)} tok · ${run.usage.cost_usd.toFixed(3)}</div>}
                  {run.toolItems.length > 0 && (
                    <details className="rounded-lg border border-[var(--border)] bg-[var(--panel-alt)]">
                      <summary className="cursor-pointer px-2 py-1.5 text-xs text-[var(--muted)] transition-colors hover:text-[var(--text)]">执行细节（{run.toolItems.length} 个工具）</summary>
                      <div className="space-y-1.5 border-t border-[var(--border)] px-2 py-2">
                        {run.toolItems.map((item) => (
                          <ToolTimelineRow key={item.seq} item={item} cwd={cwd} onOpenFile={(file) => void store.openFilePreview(file)} />
                        ))}
                      </div>
                    </details>
                  )}
                  {run.changedFiles.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {run.changedFiles.map((file) => (
                        <button key={file} type="button" onClick={() => void store.openFileInInspector(file)} className="rounded-md border border-[var(--border)] px-1.5 py-0.5 font-mono text-2xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">{file}</button>
                      ))}
                    </div>
                  )}
                  {run.text && <div className="max-h-40 overflow-y-auto whitespace-pre-wrap text-xs text-[var(--muted)]">{run.text.slice(0, 1200)}</div>}
                  <div className="flex justify-end pt-1">
                    <button type="button" disabled={busy || running} onClick={() => void act(() => rpc("assistant.session.reset", { thread_id: threadId, assistant_id: run.assistantId }))} className={BUTTON}>清空「{run.name}」上下文</button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="flex shrink-0 flex-wrap gap-1.5 border-t border-[var(--border)] px-2 py-2">
        <button type="button" disabled={busy || active.length === 0} onClick={() => void act(() => rpc("assistant.run.interrupt", { thread_id: threadId }))} className={BUTTON}>全部停止</button>
        {skippable && (
          <button type="button" disabled={busy || active.length > 0} onClick={() => void act(() => rpc("assistant.run.continue", { thread_id: threadId, dispatch_id: skippable.dispatchId }))} className={BUTTON}>继续剩余助手</button>
        )}
      </div>
    </div>
  );
}
