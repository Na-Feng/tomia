import { useCallback, useRef, useState } from "react";
import { IconArrowDown, IconChevronDown, IconPin, IconSearch, IconSend } from "../icons";
import type { TurnSection } from "../outline";
import { buildOutlineTicks, filterOutlineTurns } from "../outline";
import { Tooltip } from "./Overlay";

const stickyMaxWidth = "sm:max-w-md";

export function StickyTurnBar({
  turn,
  totalTurns,
  collapsed,
  onToggleCollapse,
  onPrev,
  onNext,
}: {
  turn: TurnSection;
  totalTurns: number;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <div className="pointer-events-none absolute inset-x-0 top-2 z-10 px-4 md:px-8">
      <div className="mx-auto max-w-3xl">
        <div className={`pointer-events-auto inline-flex h-7 max-w-full animate-fade-in items-center gap-1 rounded-lg border border-[var(--border)]/80 px-1.5 text-xs surface-popover ${stickyMaxWidth}`}>
          <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">#{turn.index}</span>
          <span className="min-w-0 truncate font-medium text-[var(--text-secondary)]">{turn.title}</span>
          <span className="ml-1 flex h-5 shrink-0 items-center gap-0.5 border-l border-[var(--border)]/70 pl-1">
            <Tooltip content={collapsed ? "展开本轮" : "收起本轮"}>
              <button
                type="button"
                aria-label={collapsed ? "展开本轮" : "收起本轮"}
                onClick={onToggleCollapse}
                className="flex h-5 w-5 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                <IconChevronDown size={12} className={`transition-transform ${collapsed ? "" : "rotate-180"}`} />
              </button>
            </Tooltip>
            {totalTurns > 1 && (
              <>
                <Tooltip content="上一轮" shortcut="Alt+↑">
                  <button
                    type="button"
                    aria-label="上一轮"
                    disabled={turn.index <= 1}
                    onClick={onPrev}
                    className="flex h-5 w-5 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-[var(--muted)] cursor-pointer"
                  >
                    <IconSend size={12} />
                  </button>
                </Tooltip>
                <Tooltip content="下一轮" shortcut="Alt+↓">
                  <button
                    type="button"
                    aria-label="下一轮"
                    disabled={turn.index >= totalTurns}
                    onClick={onNext}
                    className="flex h-5 w-5 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-[var(--muted)] cursor-pointer"
                  >
                    <IconArrowDown size={12} />
                  </button>
                </Tooltip>
              </>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}

export function ConversationOutline({
  turns,
  activeTurnSeq,
  activeAnchorId,
  open,
  onOpenChange,
  onJump,
}: {
  turns: TurnSection[];
  activeTurnSeq?: number;
  activeAnchorId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onJump: (anchorId: string, turnSeq: number) => void;
}) {
  const [pinned, setPinned] = useState(false);
  const [query, setQuery] = useState("");
  const leaveTimer = useRef<number | undefined>(undefined);
  const visible = open || pinned;
  const filtered = filterOutlineTurns(turns, query);

  function cancelClose() {
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = undefined;
  }

  function scheduleClose() {
    if (pinned) return;
    cancelClose();
    leaveTimer.current = window.setTimeout(() => onOpenChange(false), 140);
  }

  function toggleOpen() {
    if (pinned) {
      setPinned(false);
      onOpenChange(false);
    } else {
      onOpenChange(!open);
    }
  }

  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const triggerRef = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    return () => window.clearTimeout(leaveTimer.current);
  }, []);

  const panelRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setPinned(false);
      onOpenChangeRef.current(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <>
      {turns.length > 0 && (
      <button
          ref={triggerRef}
          type="button"
          aria-label="对话目录"
          onClick={toggleOpen}
          onMouseEnter={() => { cancelClose(); onOpenChange(true); }}
          onMouseLeave={scheduleClose}
          className="hidden sm:flex absolute right-2 top-1/2 -translate-y-1/2 z-20 max-h-[min(52vh,260px)] overflow-hidden flex-col items-end gap-1 rounded-lg py-2 px-1.5 transition-colors hover:bg-[var(--hover)] cursor-pointer"
        >
          {buildOutlineTicks(turns, activeTurnSeq, activeAnchorId).map((tick) => (
            <span
              key={tick.key}
              className={`h-0.5 shrink-0 rounded-full transition-colors ${tick.kind === "turn" ? "w-3.5" : "w-2"} ${tick.pending ? "bg-[var(--warn)]" : tick.active ? "bg-[var(--text)]" : "bg-[var(--border-strong)]/70"}`}
            />
          ))}
        </button>
      )}

      {visible && (
        <div
          ref={panelRef}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
          className="absolute right-8 top-1/2 z-30 w-64 max-w-[calc(100vw-32px)] -translate-y-1/2 surface-popover rounded-2xl border border-[var(--border-strong)] p-2.5 animate-pop-in"
        >
          <div className="flex h-8 items-center gap-1.5">
            <span className="relative min-w-0 flex-1">
              <IconSearch size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--muted)]" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索提问或章节标题..."
                className="h-8 w-full rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] pl-8 pr-2 text-ui placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none"
              />
            </span>
            <Tooltip content={pinned ? "取消固定" : "固定目录"}>
              <button
                type="button"
                aria-label={pinned ? "取消固定目录" : "固定目录"}
                onClick={() => {
                  if (pinned) {
                    setPinned(false);
                    onOpenChange(false);
                  } else {
                    setPinned(true);
                    onOpenChange(true);
                  }
                }}
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors cursor-pointer ${pinned ? "surface-selected" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
              >
                <IconPin size={14} />
              </button>
            </Tooltip>
          </div>

          <div className="mt-2 max-h-80 overflow-y-auto space-y-1">
            {filtered.length === 0 && <div className="py-4 text-center text-xs text-[var(--muted)]">无匹配章节</div>}
            {filtered.map((turn) => (
              <div key={turn.seq}>
                <button
                  type="button"
                  onClick={() => {
                    onJump(turn.anchorId, turn.seq);
                    if (!pinned) onOpenChange(false);
                  }}
                  className={`flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-ui transition-colors cursor-pointer ${activeTurnSeq === turn.seq ? "surface-selected font-medium" : "text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
                >
                  <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">#{turn.index}</span>
                  <span className="min-w-0 flex-1 truncate">{turn.title}</span>
                  {turn.hasPendingApproval ? (
                    <span className="shrink-0 text-[var(--warn)] text-2xs font-mono">待审</span>
                  ) : turn.toolCount > 0 ? (
                    <span className="shrink-0 text-2xs font-mono tabular-nums text-[var(--muted)]">{turn.toolCount} 步</span>
                  ) : null}
                </button>
                {turn.headings.map((heading) => {
                  const indent = heading.level === 1 ? "pl-4" : heading.level === 2 ? "pl-6" : "pl-8";
                  return (
                    <button
                      key={heading.anchorId}
                      type="button"
                      onClick={() => {
                        onJump(heading.anchorId, turn.seq);
                        if (!pinned) onOpenChange(false);
                      }}
                      className={`flex h-7 w-full items-center rounded-lg pr-2 text-left text-xs transition-colors hover:bg-[var(--hover)] cursor-pointer ${indent} ${activeAnchorId === heading.anchorId ? "bg-[var(--hover)] text-[var(--text)] font-medium" : "text-[var(--muted)]"}`}
                    >
                      <span className="min-w-0 flex-1 truncate">{heading.title}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
