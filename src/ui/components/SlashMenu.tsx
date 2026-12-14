import { IconBranch, IconFile, IconModeCode, IconModePlan, IconCollab, IconNewThread, IconRetry, IconSearch, IconCheck } from "../icons";
import type { SlashEntry } from "../slashUtils";

function entryIcon(entry: SlashEntry): React.ReactNode {
  if (entry.kind === "skill") return <IconFile size={14} />;
  switch (entry.payload.type) {
    case "compact": return <IconRetry size={14} />;
    case "handoff": return <IconBranch size={14} />;
    case "fork": return <IconBranch size={14} />;
    case "export": return <IconFile size={14} />;
    case "mode": return entry.payload.mode === "plan" ? <IconModePlan size={14} /> : entry.payload.mode === "collab" ? <IconCollab size={14} /> : <IconModeCode size={14} />;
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
  return (
    <div className="py-1">
      <div className="px-2.5 pb-1 pt-0.5 text-xs text-[var(--muted)]">斜杠命令 · 技能 · Tab/Enter 选中</div>
      {entries.length === 0 && <div className="px-2.5 py-2 text-ui text-[var(--muted)]">没有匹配的命令或技能</div>}
      {entries.map((entry, index) => (
        <button
          key={entry.id}
          type="button"
          tabIndex={-1}
          data-index={index}
          onMouseDown={(e) => { e.preventDefault(); onSelect(entry); }}
          onMouseEnter={() => onHoverIndex(index)}
          className={`flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors cursor-pointer ${index === activeIndex ? "bg-[var(--panel-alt)] text-[var(--text)]" : "text-[var(--text-secondary)] hover:bg-[var(--hover)]"}`}
        >
          <span className="shrink-0 text-[var(--muted)]">{entryIcon(entry)}</span>
          <span className="shrink-0 font-mono text-xs text-[var(--accent)]">{entry.command}</span>
          <span className="min-w-0 flex-1 truncate text-ui">{entry.label}</span>
          {entry.hint ? <span className="max-w-40 shrink-0 truncate text-xs text-[var(--muted)]">{entry.hint}</span> : null}
        </button>
      ))}
    </div>
  );
}
