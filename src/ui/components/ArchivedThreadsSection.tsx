import { useEffect, useRef, useState } from "react";
import {
  IconArchive, IconCheck, IconFile, IconMore, IconRefresh, IconTrash, iconForBrand,
} from "../icons";
import { engineBrandSlug } from "../../brands";
import type { EngineName, ThreadRecord } from "../../types";
import { shallowEqual, store, useWorkbenchSelector } from "../store";
import {
  deleteThread, deleteThreadsBatch, exportThreadDownload, listArchivedThreads,
  purgeArchivedThreads, restoreThread, restoreThreadsBatch,
} from "../threadActions";
import { pushToast } from "../toast";
import { Collapse, CollapseCaret, Dialog, Menu, Tooltip, type AnchorPoint } from "./Overlay";

export function EngineMark({ engine }: { engine: EngineName }) {
  const slug = engineBrandSlug(engine);
  const Icon = slug ? iconForBrand(slug) : undefined;
  if (!Icon) return <span className="shrink-0">{engine}</span>;
  return (
    <span title={engine} className="inline-flex shrink-0 items-center">
      <Icon size={12} />
    </span>
  );
}

export function ArchivedThreadsSection({ onCloseMobile }: { onCloseMobile?: () => void }) {
  const { archivedCount, archivedRevision } = useWorkbenchSelector((s) => ({
    archivedCount: s.archivedCount,
    archivedRevision: s.archivedRevision,
  }), shallowEqual);
  const [open, setOpen] = useState(false);
  const [threads, setThreads] = useState<ThreadRecord[] | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmMode, setConfirmMode] = useState<"purge" | "batch" | null>(null);
  const [busy, setBusy] = useState(false);

  const effectiveCount = threads !== null ? threads.length : archivedCount;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void listArchivedThreads()
      .then((list) => {
        if (cancelled) return;
        setThreads(list);
        setSelectedIds((prev) => {
          if (prev.size === 0) return prev;
          const valid = new Set(list.map((item) => item.id));
          const next = new Set([...prev].filter((id) => valid.has(id)));
          return next.size === prev.size ? prev : next;
        });
        if (list.length === 0) setSelecting(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setThreads([]);
        pushToast(err instanceof Error ? err.message : "加载已归档会话失败", "err");
      });
    return () => { cancelled = true; };
  }, [open, archivedRevision]);

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAll() {
    if (!threads || threads.length === 0) return;
    if (selectedIds.size === threads.length) setSelectedIds(new Set());
    else setSelectedIds(new Set(threads.map((item) => item.id)));
  }

  async function handleBatchRestore() {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    setBusy(true);
    try {
      const res = await restoreThreadsBatch(ids);
      setSelectedIds(new Set());
      if (res.restored.length > 0) {
        const msg = res.skipped.length > 0 ? `已恢复 ${res.restored.length} 条会话，${res.skipped.length} 条跳过` : `已恢复 ${res.restored.length} 条会话`;
        pushToast(msg, "ok");
      } else if (res.skipped.length > 0) {
        pushToast(res.skipped[0]?.reason || "恢复失败", "warn");
      }
    } catch (err: unknown) {
      pushToast(err instanceof Error ? err.message : "批量恢复失败", "err");
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmDelete() {
    const mode = confirmMode;
    if (!mode) return;
    setBusy(true);
    try {
      if (mode === "purge") {
        const res = await purgeArchivedThreads();
        setConfirmMode(null);
        setSelecting(false);
        setSelectedIds(new Set());
        if (threads !== null) setThreads([]);
        if (res.deleted.length > 0) {
          const msg = res.skipped.length > 0 ? `已清空 ${res.deleted.length} 条已归档会话，${res.skipped.length} 条跳过` : `已清空 ${res.deleted.length} 条已归档会话`;
          pushToast(msg, "ok");
        } else {
          pushToast("暂无可清理的已归档会话", "info");
        }
      } else {
        const ids = [...selectedIds];
        if (ids.length === 0) { setConfirmMode(null); return; }
        const res = await deleteThreadsBatch(ids);
        setConfirmMode(null);
        setSelectedIds(new Set());
        if (res.deleted.length > 0) {
          const msg = res.skipped.length > 0 ? `已永久删除 ${res.deleted.length} 条会话，${res.skipped.length} 条跳过` : `已永久删除 ${res.deleted.length} 条会话`;
          pushToast(msg, "ok");
        } else if (res.skipped.length > 0) {
          pushToast(res.skipped[0]?.reason || "删除失败", "warn");
        }
      }
    } catch (err: unknown) {
      pushToast(err instanceof Error ? err.message : "删除失败", "err");
    } finally {
      setBusy(false);
    }
  }

  const allSelected = Boolean(threads && threads.length > 0 && selectedIds.size === threads.length);
  const confirmCount = confirmMode === "purge" ? effectiveCount : selectedIds.size;

  return (
    <div className="border-t border-[var(--border)] pt-2">
      <div className="group flex h-7 w-full items-center gap-1 rounded-md pl-2 pr-1 text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)]">
        <button
          type="button"
          onClick={() => {
            const next = !open;
            setOpen(next);
            if (!next) { setSelecting(false); setSelectedIds(new Set()); }
          }}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left cursor-pointer"
        >
          <CollapseCaret open={open} />
          <IconArchive size={12} className="shrink-0" />
          <span className="truncate">已归档</span>
          {effectiveCount > 0 && <span className="shrink-0 text-2xs tabular-nums opacity-70">{effectiveCount}</span>}
        </button>
        {effectiveCount > 0 && (
          <div className={`flex shrink-0 items-center gap-0.5 transition-opacity ${open || selecting ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"}`}>
            {selecting ? (
              <button
                type="button"
                onClick={() => { setSelecting(false); setSelectedIds(new Set()); }}
                className="h-5 rounded-md px-1.5 text-2xs font-medium text-[var(--text)] transition-colors hover:bg-[var(--panel-alt)] cursor-pointer"
              >
                完成
              </button>
            ) : (
              <>
                <Tooltip content="多选批量恢复或删除">
                  <button
                    type="button"
                    onClick={() => { setOpen(true); setSelecting(true); setSelectedIds(new Set()); }}
                    className="h-5 rounded-md px-1.5 text-2xs text-[var(--muted)] transition-colors hover:bg-[var(--panel-alt)] hover:text-[var(--text)] cursor-pointer"
                  >
                    多选
                  </button>
                </Tooltip>
                <Tooltip content="清空全部已归档会话">
                  <button
                    type="button"
                    aria-label="清空已归档"
                    onClick={() => setConfirmMode("purge")}
                    className="h-5 rounded-md px-1.5 text-2xs text-[var(--muted)] transition-colors hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer"
                  >
                    清空
                  </button>
                </Tooltip>
              </>
            )}
          </div>
        )}
      </div>

      <Collapse open={open}>
        <div className="mt-1 space-y-1 px-1">
          {selecting && threads && threads.length > 0 && (
            <div className="flex items-center justify-between gap-1 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2 py-1.5 text-2xs">
              <button
                type="button"
                onClick={toggleSelectAll}
                className="flex items-center gap-1.5 font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text)] cursor-pointer"
              >
                <span className={`flex h-3.5 w-3.5 items-center justify-center rounded border transition-colors ${allSelected ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--on-solid)]" : "border-[var(--border-strong)] bg-[var(--panel-alt)]"}`}>
                  {allSelected && <IconCheck size={12} />}
                </span>
                <span>{allSelected ? "取消全选" : "全选"}</span>
              </button>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={selectedIds.size === 0 || busy}
                  onClick={() => void handleBatchRestore()}
                  className="h-6 rounded-md px-2 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  恢复{selectedIds.size > 0 ? ` (${selectedIds.size})` : ""}
                </button>
                <button
                  type="button"
                  disabled={selectedIds.size === 0 || busy}
                  onClick={() => setConfirmMode("batch")}
                  className="h-6 rounded-md px-2 font-medium text-[var(--err)] transition-colors hover:bg-[var(--err-soft)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  删除{selectedIds.size > 0 ? ` (${selectedIds.size})` : ""}
                </button>
              </div>
            </div>
          )}

          {threads === null ? (
            <div className="px-2 py-1 text-xs text-[var(--muted)]">加载中…</div>
          ) : threads.length === 0 ? (
            <div className="px-2 py-1 text-xs text-[var(--muted)]">暂无已归档会话</div>
          ) : (
            threads.map((thread) => (
              <ArchivedRow
                key={thread.id}
                thread={thread}
                selecting={selecting}
                checked={selectedIds.has(thread.id)}
                onToggleSelect={() => toggleSelect(thread.id)}
                onCloseMobile={onCloseMobile}
              />
            ))
          )}
        </div>
      </Collapse>

      <Dialog
        open={confirmMode !== null}
        onClose={() => { if (!busy) setConfirmMode(null); }}
        label={confirmMode === "purge" ? "清空已归档会话" : "批量删除已归档会话"}
        size="sm"
        className="rounded-xl border border-[var(--border-strong)] p-5 surface-popover"
      >
        <div className="space-y-3">
          <div className="text-sm font-semibold text-[var(--text)]">
            {confirmMode === "purge" ? `清空全部 ${confirmCount} 条已归档会话？` : `永久删除选中的 ${confirmCount} 条会话？`}
          </div>
          <p className="text-xs leading-relaxed text-[var(--muted)]">
            永久删除后无法恢复，相关历史消息与隔离 Worktree 也会一并清理（不会影响本地项目主目录文件）。
          </p>
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmMode(null)}
              className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 cursor-pointer"
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleConfirmDelete()}
              className="h-8 rounded-lg bg-[var(--err)] px-3 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {busy ? "删除中…" : confirmMode === "purge" ? "确认清空" : "确认永久删除"}
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

function ArchivedRow({
  thread, selecting, checked, onToggleSelect, onCloseMobile,
}: {
  thread: ThreadRecord;
  selecting: boolean;
  checked: boolean;
  onToggleSelect: () => void;
  onCloseMobile?: () => void;
}) {
  const moreRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState<AnchorPoint | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  function closeMenu() {
    setMenuOpen(false);
    setMenuPoint(null);
    setConfirming(false);
  }

  function handleContextMenu(e: React.MouseEvent) {
    if (selecting || busy) return;
    e.preventDefault();
    e.stopPropagation();
    setConfirming(false);
    setMenuPoint({ x: e.clientX, y: e.clientY });
    setMenuOpen(true);
  }

  return (
    <div
      onClick={selecting ? onToggleSelect : undefined}
      onContextMenu={handleContextMenu}
      className={`group relative flex items-center gap-2 rounded-lg px-3 py-2 text-ui text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] ${selecting ? "cursor-pointer" : ""} ${selecting && checked ? "surface-selected" : ""}`}
    >
      {selecting ? (
        <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${checked ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--on-solid)]" : "border-[var(--border-strong)] bg-[var(--panel)]"}`}>
          {checked && <IconCheck size={12} />}
        </span>
      ) : (
        <IconArchive size={12} className="shrink-0 text-[var(--muted)]" />
      )}
      <div className="min-w-0 flex-1">
        <div title={thread.title} className="truncate">{thread.title}</div>
        <div className="flex min-w-0 items-center gap-2 truncate text-xs text-[var(--muted)]">
          <EngineMark engine={thread.engine} />
          {thread.model && <span className="truncate">{thread.model.replace(/^group\//, "")}</span>}
        </div>
      </div>
      {!selecting && (
        <button
          ref={moreRef}
          type="button"
          aria-label="已归档会话操作"
          disabled={busy}
          onClick={(e) => {
            e.stopPropagation();
            if (menuOpen && !menuPoint) closeMenu();
            else { setMenuPoint(null); setConfirming(false); setMenuOpen(true); }
          }}
          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--muted)] transition-opacity hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer ${menuOpen ? "opacity-100" : "opacity-60 group-hover:opacity-100 group-focus-within:opacity-100"}`}
        >
          <IconMore size={14} />
        </button>
      )}
      <Menu
        open={menuOpen}
        onClose={closeMenu}
        anchorRef={moreRef}
        anchorPoint={menuPoint}
        align="end"
        items={[
          {
            key: "restore", label: "恢复会话", icon: <IconRefresh size={14} />,
            onSelect: () => {
              setBusy(true);
              void restoreThread(thread.id)
                .then((restored) => store.selectThread(restored.id))
                .then(() => { pushToast(`已恢复「${thread.title}」`, "ok"); onCloseMobile?.(); })
                .catch((err: unknown) => pushToast(err instanceof Error ? err.message : "恢复会话失败", "err"))
                .finally(() => setBusy(false));
            },
          },
          {
            key: "export-md", label: "导出 Markdown", icon: <IconFile size={14} />,
            onSelect: () => void exportThreadDownload(thread.id, "markdown")
              .then(() => pushToast("已导出 Markdown", "ok"))
              .catch((err: unknown) => pushToast(err instanceof Error ? err.message : "导出失败", "err")),
          },
          confirming
            ? {
                key: "delete", label: "确认永久删除", icon: <IconTrash size={14} />, danger: true, separator: true,
                onSelect: () => {
                  setBusy(true);
                  void deleteThread(thread.id)
                    .then(() => pushToast(`已永久删除「${thread.title}」`, "ok"))
                    .catch((err: unknown) => pushToast(err instanceof Error ? err.message : "删除失败", "err"))
                    .finally(() => setBusy(false));
                },
              }
            : { key: "delete", label: "永久删除", icon: <IconTrash size={14} />, danger: true, separator: true, keepOpen: true, onSelect: () => setConfirming(true) },
        ]}
      />
    </div>
  );
}
