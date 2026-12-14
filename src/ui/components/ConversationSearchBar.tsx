import { useMemo, useState } from "react";
import { IconChevronRight, IconClose, IconSearch } from "../icons";
import type { TurnSection } from "../outline";
import { searchConversationTurns } from "../turnInsights";
import { Tooltip } from "./Overlay";

export function ConversationSearchBar({
  turns,
  onJump,
  onClose,
}: {
  turns: TurnSection[];
  onJump: (anchorId: string, turnSeq: number) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const hits = useMemo(() => searchConversationTurns(turns, query), [turns, query]);
  const safeIndex = hits.length > 0 ? Math.min(index, hits.length - 1) : 0;
  const active = hits[safeIndex];

  function go(nextIndex: number) {
    if (hits.length === 0) return;
    const wrapped = (nextIndex + hits.length) % hits.length;
    setIndex(wrapped);
    const hit = hits[wrapped];
    if (hit) onJump(hit.anchorId, hit.turnSeq);
  }

  return (
    <div className="z-20 border-b border-[var(--border)] bg-[var(--panel)] px-4 py-2 surface-card animate-pop-in">
      <div className="mx-auto flex max-w-3xl items-center gap-2">
        <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--panel-alt)]/60 px-2.5">
          <IconSearch size={14} className="shrink-0 text-[var(--muted)]" />
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              const next = e.target.value;
              setQuery(next);
              setIndex(0);
              const first = searchConversationTurns(turns, next)[0];
              if (first) onJump(first.anchorId, first.turnSeq);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") { e.preventDefault(); onClose(); }
              else if (e.key === "Enter") { e.preventDefault(); go(safeIndex + (e.shiftKey ? -1 : 1)); }
            }}
            placeholder="在当前对话中搜索（Enter 下一条 · ⇧Enter 上一条）…"
            className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none"
          />
          {query && (
            <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">
              {hits.length > 0 ? `${safeIndex + 1}/${hits.length}` : "0 条"}
            </span>
          )}
        </div>
        <Tooltip content="上一条匹配 (⇧Enter)">
          <button
            type="button"
            disabled={hits.length === 0}
            aria-label="上一条匹配"
            onClick={() => go(safeIndex - 1)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border)] text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 cursor-pointer"
          >
            <span className="-rotate-90 flex"><IconChevronRight size={12} /></span>
          </button>
        </Tooltip>
        <Tooltip content="下一条匹配 (Enter)">
          <button
            type="button"
            disabled={hits.length === 0}
            aria-label="下一条匹配"
            onClick={() => go(safeIndex + 1)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border)] text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 cursor-pointer"
          >
            <span className="rotate-90 flex"><IconChevronRight size={12} /></span>
          </button>
        </Tooltip>
        <Tooltip content="关闭搜索 (Esc)">
          <button
            type="button"
            aria-label="关闭搜索"
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={14} />
          </button>
        </Tooltip>
      </div>
      {active && (
        <div className="mx-auto mt-1.5 flex max-w-3xl items-center gap-2 text-xs text-[var(--muted)]">
          <span className="shrink-0 rounded-md bg-[var(--panel-alt)] px-1.5 py-0.5 font-mono text-2xs tabular-nums">
            {active.kind === "user" ? "提问" : active.kind === "assistant" ? "回复" : active.kind === "tool" ? "工具" : "提示"}
          </span>
          <span className="min-w-0 flex-1 truncate">{active.snippet}</span>
        </div>
      )}
    </div>
  );
}
