import { useEffect, useMemo, useRef, useState } from "react";
import type { ThreadRecord } from "../../types";
import { pathBaseName } from "../directoryPickerUtils";
import { IconAdd, IconClose, IconEdit, IconPin } from "../icons";
import type { OpenThreadTab } from "../threadTabs";
import { Menu, Tooltip, type AnchorPoint, type MenuItem } from "./Overlay";

function tabWorkspaceKey(thread: ThreadRecord): string {
  return thread.workspace_mode === "none" ? "__standalone__" : (thread.project_root || thread.cwd || "");
}

function tabWorkspaceLabel(thread: ThreadRecord): string {
  if (thread.workspace_mode === "none") return "自由";
  const dir = thread.project_root || thread.cwd || "";
  return dir ? pathBaseName(dir) : "";
}

function tabStatusDot(thread: ThreadRecord, unread: boolean): { cls: string; label: string } | null {
  if (thread.status === "WAITING_APPROVAL" || thread.status === "WAITING_INPUT") {
    return { cls: "bg-[var(--warn)] animate-pulse", label: "待确认" };
  }
  if (thread.status === "RUNNING") {
    return { cls: "bg-[var(--link)] animate-pulse", label: "运行中" };
  }
  if (thread.status === "ERROR") {
    return { cls: "bg-[var(--err)]", label: "出错" };
  }
  if (unread) {
    return { cls: "bg-[var(--link)]", label: "已完成" };
  }
  return null;
}

export function ThreadTabBar({
  tabs,
  threads,
  activeThreadId,
  unreadIds,
  renaming,
  onSelect,
  onClose,
  onNewDraft,
  onTogglePin,
  onCloseOthers,
  onCloseIdle,
  onStartRename,
  onChangeRename,
  onCommitRename,
  onCancelRename,
}: {
  tabs: readonly OpenThreadTab[];
  threads: readonly ThreadRecord[];
  activeThreadId: string | null;
  unreadIds: readonly string[];
  renaming: { threadId: string; text: string } | null;
  onSelect: (threadId: string) => void;
  onClose: (threadId: string) => void;
  onNewDraft: () => void;
  onTogglePin: (threadId: string) => void;
  onCloseOthers: (keepId: string) => void;
  onCloseIdle: () => void;
  onStartRename: (thread: ThreadRecord) => void;
  onChangeRename: (text: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
}) {
  const stripRef = useRef<HTMLDivElement>(null);
  const tabElRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [contextMenu, setContextMenu] = useState<{ tab: OpenThreadTab; thread: ThreadRecord; point: AnchorPoint } | null>(null);

  const threadById = useMemo(() => new Map(threads.map((t) => [t.id, t])), [threads]);
  const unreadSet = useMemo(() => new Set(unreadIds), [unreadIds]);

  const resolvedTabs = useMemo(
    () => tabs.map((tab) => ({ tab, thread: threadById.get(tab.id) })).filter((entry): entry is { tab: OpenThreadTab; thread: ThreadRecord } => Boolean(entry.thread)),
    [tabs, threadById],
  );

  const multiWorkspace = useMemo(() => {
    const keys = new Set<string>();
    for (const { thread } of resolvedTabs) keys.add(tabWorkspaceKey(thread));
    return keys.size > 1;
  }, [resolvedTabs]);

  useEffect(() => {
    if (!activeThreadId) return;
    tabElRefs.current.get(activeThreadId)?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeThreadId, resolvedTabs.length]);

  const menuItems: MenuItem[] = contextMenu
    ? [
        {
          key: "rename",
          label: "重命名",
          icon: <IconEdit size={14} />,
          onSelect: () => onStartRename(contextMenu.thread),
        },
        {
          key: "pin",
          label: contextMenu.tab.pinned ? "取消固定" : "固定标签",
          icon: <IconPin size={14} />,
          onSelect: () => onTogglePin(contextMenu.tab.id),
        },
        {
          key: "close",
          label: "关闭标签",
          icon: <IconClose size={14} />,
          separator: true,
          onSelect: () => onClose(contextMenu.tab.id),
        },
        {
          key: "close-others",
          label: "关闭其他标签",
          disabled: resolvedTabs.length <= 1,
          onSelect: () => onCloseOthers(contextMenu.tab.id),
        },
        {
          key: "close-idle",
          label: "关闭空闲标签",
          onSelect: onCloseIdle,
        },
      ]
    : [];

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <div
        ref={stripRef}
        role="tablist"
        aria-label="已打开的会话标签"
        onWheel={(event) => {
          const el = stripRef.current;
          if (!el || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
          if (el.scrollWidth > el.clientWidth) {
            el.scrollLeft += event.deltaY;
          }
        }}
        className="flex min-w-0 items-center gap-1 overflow-x-auto no-scrollbar py-1"
      >
        {resolvedTabs.map(({ tab, thread }) => {
          const active = thread.id === activeThreadId;
          const dot = tabStatusDot(thread, unreadSet.has(thread.id));
          const wsLabel = multiWorkspace ? tabWorkspaceLabel(thread) : "";
          const isRenaming = renaming?.threadId === thread.id;
          const tip = `${thread.title}${tabWorkspaceLabel(thread) ? ` · ${tabWorkspaceLabel(thread)}` : ""}${dot ? ` (${dot.label})` : ""}`;
          return (
            <div
              key={tab.id}
              ref={(el) => {
                if (el) tabElRefs.current.set(tab.id, el);
                else tabElRefs.current.delete(tab.id);
              }}
              role="tab"
              aria-selected={active}
              title={tip}
              onMouseDown={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  onClose(tab.id);
                }
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                setContextMenu({ tab, thread, point: { x: event.clientX, y: event.clientY } });
              }}
              className={`group/tab desktop-no-drag flex h-8 shrink-0 items-center gap-1.5 rounded-lg pl-2.5 pr-1.5 text-xs transition-colors select-none ${active ? "max-w-[240px] bg-[var(--panel)] text-[var(--text)] ring-1 ring-[var(--border-strong)]" : "max-w-[188px] text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text-secondary)]"}`}
            >
              {dot ? (
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot.cls}`} aria-label={dot.label} />
              ) : tab.pinned ? (
                <IconPin size={12} className="shrink-0 opacity-70" />
              ) : null}

              {isRenaming ? (
                <input
                  autoFocus
                  value={renaming.text}
                  onChange={(e) => onChangeRename(e.target.value)}
                  onBlur={onCommitRename}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") onCommitRename();
                    if (e.key === "Escape") onCancelRename();
                  }}
                  className="h-6 w-36 rounded bg-[var(--panel-alt)] px-1.5 text-xs font-medium text-[var(--text)] ring-1 ring-[var(--border-strong)] focus:outline-none"
                />
              ) : (
                <button
                  type="button"
                  onClick={() => onSelect(tab.id)}
                  onDoubleClick={() => onStartRename(thread)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left cursor-pointer"
                >
                  <span className={`min-w-0 truncate ${active ? "font-medium" : ""}`}>{thread.title}</span>
                  {wsLabel && (
                    <span className="max-w-14 shrink-0 truncate rounded bg-[var(--panel-alt)] px-1 py-0.5 font-mono text-2xs text-[var(--muted)]">
                      {wsLabel}
                    </span>
                  )}
                </button>
              )}

              {!isRenaming && (
                <button
                  type="button"
                  aria-label={`关闭标签 ${thread.title}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onClose(tab.id);
                  }}
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[var(--muted)] transition-opacity hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer ${active ? "opacity-70 hover:opacity-100" : "opacity-0 group-hover/tab:opacity-80 hover:!opacity-100"}`}
                >
                  <IconClose size={12} />
                </button>
              )}
            </div>
          );
        })}

        {activeThreadId === null && (
          <div
            role="tab"
            aria-selected
            className="desktop-no-drag flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--panel)] px-2.5 text-xs font-medium text-[var(--text)] ring-1 ring-[var(--border-strong)] select-none"
          >
            <span>新会话</span>
          </div>
        )}

        <Tooltip content="新会话" side="bottom">
          <button
            type="button"
            aria-label="新建会话标签"
            onClick={onNewDraft}
            className="desktop-no-drag flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconAdd size={14} />
          </button>
        </Tooltip>
      </div>

      <Menu
        open={Boolean(contextMenu)}
        onClose={() => setContextMenu(null)}
        anchorPoint={contextMenu?.point ?? null}
        className="w-40"
        items={menuItems}
      />
    </div>
  );
}
