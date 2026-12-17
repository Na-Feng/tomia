import { useState } from "react";
import type { TurnSnapshotFile } from "../../types";
import { rpc } from "../api";
import { IconChevronDown, IconChevronRight, IconDiff, IconUndo } from "../icons";
import { store } from "../store";
import { pushToast } from "../toast";

export interface TurnSnapshotSummary {
  id: string;
  files: TurnSnapshotFile[];
  reversible: boolean;
  status: "applied" | "undone";
}

export function TurnSnapshotBar({ snapshot, threadId }: { snapshot: TurnSnapshotSummary; threadId?: string }) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<"applied" | "undone">(snapshot.status);

  const additions = snapshot.files.reduce((sum, f) => sum + f.additions, 0);
  const deletions = snapshot.files.reduce((sum, f) => sum + f.deletions, 0);

  async function toggleRewind() {
    if (busy || !snapshot.reversible) return;
    setBusy(true);
    const action = status === "applied" ? "undo" : "redo";
    try {
      const updated = await rpc<{ status: "applied" | "undone" }>("thread.rewind_turn_changes", {
        snapshot_id: snapshot.id,
        action,
      });
      setStatus(updated.status);
      pushToast(action === "undo" ? "已撤销本轮代码改动" : "已恢复本轮代码改动", "ok");
      await store.refreshWorkspace(threadId ?? null);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 rounded-xl border border-[var(--border)] bg-[var(--panel)]/70 px-3 py-1.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 items-center gap-1.5 text-left text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
        >
          {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          <IconDiff size={12} className="shrink-0 text-[var(--muted)]" />
          <span className={status === "undone" ? "line-through text-[var(--muted)]" : ""}>
            本轮变更 {snapshot.files.length} 个文件
          </span>
          <span className="font-mono text-2xs tabular-nums text-[var(--ok)]">+{additions}</span>
          <span className="font-mono text-2xs tabular-nums text-[var(--err)]">-{deletions}</span>
          {status === "undone" && <span className="rounded bg-[var(--panel-alt)] px-1.5 py-0.5 text-2xs text-[var(--muted)]">已撤销</span>}
        </button>
        {snapshot.reversible && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void toggleRewind()}
            className="flex h-6 shrink-0 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 text-2xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 cursor-pointer"
          >
            <IconUndo size={12} />
            <span>{busy ? "处理中..." : status === "applied" ? "撤销本轮" : "恢复本轮"}</span>
          </button>
        )}
      </div>
      {expanded && (
        <div className="mt-1.5 space-y-0.5 border-t border-[var(--border)]/60 pt-1.5 font-mono text-2xs">
          {snapshot.files.map((f) => (
            <div key={f.path} className="flex items-center justify-between gap-2 text-[var(--text-secondary)]">
              <span className="truncate">
                <span className="mr-1.5 text-[var(--muted)]">{f.status}</span>
                {f.path}
              </span>
              <span className="shrink-0 tabular-nums">
                {f.additions > 0 && <span className="mr-1 text-[var(--ok)]">+{f.additions}</span>}
                {f.deletions > 0 && <span className="text-[var(--err)]">-{f.deletions}</span>}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
