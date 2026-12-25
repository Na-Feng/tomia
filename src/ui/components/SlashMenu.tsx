import { useEffect, useRef } from "react";
import { IconBranch, IconCheck, IconCollab, IconFile, IconFusion, IconModeCode, IconNewThread, IconRetry, IconSearch, IconTrash } from "../icons";
import type { SlashEntry } from "../slashUtils";

function entryIcon(entry: SlashEntry): React.ReactNode {
  if (entry.kind === "skill") return <IconFile size={14} />;
  switch (entry.payload.type) {
    case "clear": return <IconTrash size={14} />;
    case "compact": return <IconRetry size={14} />;
    case "handoff": return <IconBranch size={14} />;
    case "fork": return <IconBranch size={14} />;
    case "export": return <IconFile size={14} />;
    case "mode": return entry.payload.mode === "collab" ? <IconCollab size={14} /> : entry.payload.mode === "fusion" ? <IconFusion size={14} /> : <IconModeCode size={14} />;
    case "perm": return <IconCheck size={14} />;
    case "new": return <IconNewThread size={14} />;
    default: return <IconSearch size={14} />;
  }
}

export function SlashMenu({ entries, activeIndex, onSelect, onHoverIndex }: {
  entries: SlashEntry[];
  activeIndex: number;
  onSelect: (entry: SlashEntry) => void;
  onHoverIndex: (index: number) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const active = containerRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    active?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, entries.length]);

  const indexed = entries.map((entry, index) => ({ entry, index }));
  const builtins = indexed.filter((item) => item.entry.kind === "builtin");
  const skills = indexed.filter((item) => item.entry.kind === "skill");

  const renderRow = ({ entry, index }: { entry: SlashEntry; index: number }) => (
    <button
      key={entry.id}
      type="button"
      tabIndex={-1}
      data-index={index}
      onMouseDown={(e) => { e.preventDefault(); onSelect(entry); }}
      onMouseEnter={() => onHoverIndex(index)}
      className={`flex h-8 w-full items-center gap-2 rounded-lg px-3 text-left transition-colors cursor-pointer ${index === activeIndex ? "bg-[var(--panel-alt)] text-[var(--text)]" : "text-[var(--text-secondary)] hover:bg-[var(--hover)]"}`}
    >
      <span className="shrink-0 text-[var(--muted)]">{entryIcon(entry)}</span>
      <span className="shrink-0 font-mono text-xs text-[var(--accent)]">{entry.command}</span>
      <span className="min-w-0 flex-1 truncate text-ui">{entry.label}</span>
      {entry.hint ? <span className="max-w-44 shrink-0 truncate text-xs text-[var(--muted)]">{entry.hint}</span> : null}
    </button>
  );

  return (
    <div ref={containerRef} className="py-1">
      {entries.length === 0 ? (
        <div className="px-3 py-2 text-ui text-[var(--muted)]">没有匹配的命令或技能</div>
      ) : (
        <>
          {builtins.length > 0 && (
            <div>
              <div className="flex items-center justify-between gap-2 px-3 pb-1 pt-1 text-2xs text-[var(--muted)]">
                <span>内置命令 · {builtins.length}</span>
                <span className="font-mono">↑↓ 切换 · Tab/Enter 选中</span>
              </div>
              {builtins.map(renderRow)}
            </div>
          )}
          {skills.length > 0 && (
            <div className={builtins.length > 0 ? "mt-1 border-t border-[var(--border)] pt-1" : undefined}>
              <div className="flex items-center justify-between gap-2 px-3 pb-1 pt-1 text-2xs text-[var(--muted)]">
                <span>技能 · {skills.length}</span>
                {builtins.length === 0 && <span className="font-mono">↑↓ 切换 · Tab/Enter 选中</span>}
              </div>
              {skills.map(renderRow)}
            </div>
          )}
        </>
      )}
    </div>
  );
}
