import { useMemo, useRef, useState } from "react";
import { filterComposerAssistants, type AssistantListItem } from "../assistantListUtils";
import { IconCheck, IconClose, IconMention, IconSearch } from "../icons";
import { AssistantAvatar } from "./AssistantAvatar";
import { Popover, Tooltip } from "./Overlay";

const SEARCH_THRESHOLD = 6;

export function AssistantPickerButton({ assistants, selectedIds, tooltip, onToggle }: {
  assistants: readonly AssistantListItem[];
  selectedIds: readonly string[];
  tooltip: string;
  onToggle: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const buttonRef = useRef<HTMLButtonElement>(null);

  const enabledCount = useMemo(() => assistants.filter((item) => item.enabled).length, [assistants]);
  const visible = useMemo(() => filterComposerAssistants(assistants, query), [assistants, query]);
  const showSearch = enabledCount > SEARCH_THRESHOLD;

  function close() {
    setOpen(false);
    setQuery("");
  }

  return (
    <>
      <Tooltip content={tooltip}>
        <button
          ref={buttonRef}
          type="button"
          aria-label="唤起助手"
          onClick={() => (open ? close() : setOpen(true))}
          className={`flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium transition-colors cursor-pointer ${selectedIds.length > 0 ? "bg-[var(--panel-alt)] text-[var(--text)] ring-1 ring-[var(--border-strong)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
        >
          <IconMention size={14} />
          <span>助手{selectedIds.length > 0 ? ` ${selectedIds.length}` : ""}</span>
        </button>
      </Tooltip>
      <Popover open={open} onClose={close} anchorRef={buttonRef} side="top" className="flex max-h-80 w-72 flex-col overflow-hidden p-1">
        {enabledCount === 0 ? (
          <div className="px-2 py-3 text-xs text-[var(--muted)]">
            {assistants.length === 0 ? "还没有助手，去「设置 → 自定义助手」创建。" : "没有已启用的助手，去「设置 → 自定义助手」启用。"}
          </div>
        ) : (
          <>
            {showSearch && (
              <div className="shrink-0 p-1 pb-1.5">
                <label className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-[var(--muted)] focus-within:border-[var(--border-strong)] focus-within:bg-[var(--panel)]">
                  <IconSearch size={12} className="shrink-0" />
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="搜索助手…"
                    className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none"
                  />
                  {query && (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      onClick={() => setQuery("")}
                      className="flex h-4 w-4 items-center justify-center rounded text-[var(--muted)] hover:text-[var(--text)] cursor-pointer"
                    >
                      <IconClose size={12} />
                    </button>
                  )}
                </label>
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {visible.length === 0 ? (
                <div className="px-2 py-4 text-center text-xs text-[var(--muted)]">没有匹配的助手</div>
              ) : (
                visible.map((assistant) => {
                  const picked = selectedIds.includes(assistant.id);
                  return (
                    <button
                      key={assistant.id}
                      type="button"
                      disabled={Boolean(assistant.invalid)}
                      title={assistant.invalid ?? assistant.description}
                      onClick={() => { onToggle(assistant.id); close(); }}
                      className={`flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors disabled:opacity-40 cursor-pointer ${picked ? "bg-[var(--panel-alt)]" : "hover:bg-[var(--hover)]"}`}
                    >
                      <AssistantAvatar avatar={assistant.avatar} name={assistant.name} size={22} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-ui text-[var(--text)]">{assistant.name}</span>
                        <span className="block truncate text-xs text-[var(--muted)]">
                          {assistant.invalid ? `不可用：${assistant.invalid}` : assistant.description || `${assistant.profile.engine}${assistant.access === "read_only" ? " · 只读" : ""}`}
                        </span>
                      </span>
                      {picked && <IconCheck size={14} className="shrink-0 text-[var(--accent)]" />}
                    </button>
                  );
                })
              )}
            </div>
          </>
        )}
      </Popover>
    </>
  );
}
