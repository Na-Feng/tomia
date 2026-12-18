import { useEffect, useMemo, useRef, useState } from "react";
import {
  IconArchive, IconEdit, IconShieldLock, IconBranch, IconCheck, IconCollab, IconCopy, IconDiff, IconFile, IconModeCode, IconModePlan, IconNewThread, IconPlay, IconRefresh, IconSearch, IconSettings, IconTrash, IconWarning,
} from "../icons";
import type { ThreadRecord, ThreadSearchHit } from "../../types";
import { rpc } from "../api";
import { store, useWorkbenchSelector, shallowEqual } from "../store";
import { archiveThreadWithUndo, compactThread, exportThreadDownload, forkThread, handoffThread, restoreAndOpenThread, searchThreads } from "../threadActions";
import { pushToast } from "../toast";
import { openUpdateModal } from "../update";
import { summarizeThreadAttention } from "../turnInsights";
import { Dialog, MOD_KEY } from "./Overlay";
import type { SettingsTab } from "../router";

interface PaletteAction {
  id: string;
  label: string;
  hint?: string;
  keywords: string;
  icon: React.ReactNode;
  run: () => void | Promise<void>;
}

function useQuickActions(
  activeThread: ThreadRecord | undefined,
  waitingCount: number,
  onOpenSearch?: () => void,
  onRenameActiveThread?: () => void,
  onRequestDeleteActiveThread?: () => void,
): PaletteAction[] {
  const theme = useWorkbenchSelector((s) => s.theme);
  const activeThreadId = activeThread?.id ?? null;
  const activeThreadTitle = activeThread?.title ?? "";
  const activeThreadBusy = Boolean(activeThread && (activeThread.status === "RUNNING" || activeThread.status === "WAITING_APPROVAL" || activeThread.status === "WAITING_INPUT"));
  return useMemo(() => {
    const settings = (tab: SettingsTab, label: string): PaletteAction => ({
      id: `settings-${tab}`, label, keywords: `settings 设置 ${label}`, icon: <IconSettings size={14} />,
      run: () => store.openSettings(tab),
    });
    const list: PaletteAction[] = [
      { id: "new-thread", label: "新建会话", keywords: "new thread 新建 会话 xinhuihua", icon: <IconNewThread size={14} />, run: () => store.startNewThreadDraft() },
      { id: "new-pipeline", label: "新建流水线", keywords: "new pipeline 流水线 liushuixian", icon: <IconPlay size={14} />, run: () => store.openPipelineNew() },
      { id: "toggle-diff", label: "切换代码变更面板", hint: `${MOD_KEY}J`, keywords: "diff panel inspector 变更 面板", icon: <IconDiff size={14} />, run: () => store.toggleInspector() },
      {
        id: "theme", label: theme === "dark" ? "切换亮色主题" : "切换暗色主题", keywords: "theme 主题 亮色 暗色 dark light", icon: <IconCheck size={14} />,
        run: () => store.setTheme(theme === "dark" ? "light" : "dark"),
      },
      {
        id: "check-updates", label: "检查更新与版本", keywords: "update upgrade release version 更新 升级 版本", icon: <IconRefresh size={14} />,
        run: () => openUpdateModal(true),
      },
      settings("general", "设置：通用"),
      settings("notifications", "设置：通知与提醒"),
      settings("diagnostics", "设置：日志与诊断"),
      settings("providers", "设置：供应商与模型"),
      settings("collab", "设置：Ensemble 角色"),
      settings("pipeline", "设置：流水线"),
      settings("policy", "设置：安全与权限"),
      settings("engines", "设置：引擎"),
    ];
    if (waitingCount > 0) {
      list.unshift({
        id: "next-waiting", label: `跳至待处理会话 (${waitingCount})`, hint: "Alt+A", keywords: "approval waiting pending 审批 问答 待处理",
        icon: <IconWarning size={14} className="text-[var(--warn)]" />,
        run: () => {
          const { waiting } = summarizeThreadAttention(store.getSnapshot().threads);
          const next = waiting.find((t) => t.id !== activeThreadId) ?? waiting[0];
          if (next) return store.selectThread(next.id);
        },
      });
    }
    if (activeThreadId) {
      list.push(
        { id: "search-conv", label: "在当前对话中搜索", hint: `${MOD_KEY}⇧F`, keywords: "search find 对话 搜索 查找", icon: <IconSearch size={14} />, run: () => onOpenSearch?.() },
        { id: "mode-code", label: "切换至编码模式", keywords: "mode code 编码 模式", icon: <IconModeCode size={14} />, run: () => store.setThreadInteractionMode(activeThreadId, "code").then(() => { pushToast("已切换至编码模式", "ok"); }) },
        { id: "mode-plan", label: "切换至规划模式（只读）", keywords: "mode plan 规划 只读", icon: <IconModePlan size={14} />, run: () => store.setThreadInteractionMode(activeThreadId, "plan").then(() => { pushToast("已切换至规划模式", "ok"); }) },
        { id: "mode-collab", label: "切换至 Ensemble 模式（四角色）", keywords: "mode ensemble collab 协作 四角色", icon: <IconCollab size={14} />, run: () => store.setThreadInteractionMode(activeThreadId, "collab").then(() => { pushToast("已切换至 Ensemble 模式", "ok"); }) },
        { id: "perm-auto", label: "权限策略：自动（安全项免审）", keywords: "permission auto 权限 自动", icon: <IconShieldLock size={14} />, run: () => store.setThreadPermissionMode(activeThreadId, "auto").then(() => { pushToast("已切换至自动权限模式", "ok"); }) },
        { id: "perm-ask", label: "权限策略：询问（命令需确认）", keywords: "permission ask 权限 询问", icon: <IconShieldLock size={14} />, run: () => store.setThreadPermissionMode(activeThreadId, "ask").then(() => { pushToast("已切换至询问权限模式", "ok"); }) },
        { id: "compact", label: "压缩当前上下文 (/compact)", keywords: "compact 压缩 上下文 yasuo", icon: <IconRefresh size={14} />, run: () => compactThread(activeThreadId).then(() => { pushToast("上下文已压缩", "ok"); }) },
        { id: "handoff", label: "交接至新会话 (/handoff)", keywords: "handoff 交接 新会话 jiaojie", icon: <IconBranch size={14} />, run: () => handoffThread({ thread_id: activeThreadId }).then(() => { pushToast("已交接至新会话", "ok"); }) },
        { id: "fork", label: "分叉当前会话", keywords: "fork 分叉 分支 会话", icon: <IconBranch size={14} />, run: () => forkThread({ thread_id: activeThreadId }).then(() => { pushToast("已分叉新会话", "ok"); }) },
        { id: "export-md", label: "导出当前会话 (Markdown)", keywords: "export markdown 导出 会话", icon: <IconFile size={14} />, run: () => exportThreadDownload(activeThreadId, "markdown").then(() => { pushToast("已导出 Markdown", "ok"); }) },
        { id: "export-json", label: "导出当前会话 (JSON)", keywords: "export json 导出 会话", icon: <IconCopy size={14} />, run: () => exportThreadDownload(activeThreadId, "json").then(() => { pushToast("已导出 JSON", "ok"); }) },
        { id: "rename-thread", label: "重命名当前会话", keywords: "rename title 重命名 改名 标题 会话", icon: <IconEdit size={14} />, run: () => { onRenameActiveThread?.(); } },
        { id: "archive-thread", label: "归档当前会话", keywords: "archive 归档 收起 会话", icon: <IconArchive size={14} />, run: () => archiveThreadWithUndo({ id: activeThreadId, title: activeThreadTitle }) },
        ...(!activeThreadBusy && onRequestDeleteActiveThread ? [
          { id: "delete-thread", label: "永久删除当前会话", keywords: "delete remove 删除 移除 会话", icon: <IconTrash size={14} className="text-[var(--err)]" />, run: () => { onRequestDeleteActiveThread(); } },
        ] : []),
      );
    }
    return list;
  }, [theme, activeThreadId, activeThreadTitle, activeThreadBusy, waitingCount, onOpenSearch, onRenameActiveThread, onRequestDeleteActiveThread]);
}

export function CommandPalette({
  open, onClose, onOpenSearch, onRenameActiveThread, onRequestDeleteActiveThread,
}: {
  open: boolean;
  onClose: () => void;
  onOpenSearch?: () => void;
  onRenameActiveThread?: () => void;
  onRequestDeleteActiveThread?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ThreadSearchHit[]>([]);
  const [fileHits, setFileHits] = useState<string[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<number>(undefined);
  const listRef = useRef<HTMLDivElement>(null);
  const snap = useWorkbenchSelector((s) => ({
    activeThread: s.activeKind === "thread" && s.activeThreadId ? s.threads.find((t) => t.id === s.activeThreadId) : undefined,
    threads: s.threads,
  }), shallowEqual);
  const activeThreadId = snap.activeThread?.id ?? null;
  const waitingThreads = useMemo(() => summarizeThreadAttention(snap.threads).waiting, [snap.threads]);
  const actions = useQuickActions(snap.activeThread, waitingThreads.length, onOpenSearch, onRenameActiveThread, onRequestDeleteActiveThread);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      setFileHits([]);
      setError(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      void searchThreads(query, true).then(setHits).catch(() => setHits([]));
      const clean = query.trim().replace(/^@/, "");
      if (activeThreadId && clean.length >= 2) {
        void rpc<{ files: string[] }>("workspace.files", { thread_id: activeThreadId, query: clean })
          .then((res) => setFileHits(res.files.slice(0, 6)))
          .catch(() => setFileHits([]));
      } else {
        setFileHits([]);
      }
    }, 150);
    return () => window.clearTimeout(timerRef.current);
  }, [query, open, activeThreadId]);

  const q = query.trim().toLowerCase();
  const filteredActions = q ? actions.filter((action) => `${action.label} ${action.keywords}`.toLowerCase().includes(q)) : actions;
  const totalCount = filteredActions.length + fileHits.length + hits.length;

  function runAction(action: PaletteAction) {
    onClose();
    void Promise.resolve(action.run()).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      pushToast(msg, "err");
    });
  }

  function openFile(file: string) {
    onClose();
    void store.openFilePreview(file);
  }

  function openHit(hit: ThreadSearchHit) {
    onClose();
    if (hit.status === "ARCHIVED") {
      void restoreAndOpenThread(hit.thread_id).catch((err: unknown) => pushToast(err instanceof Error ? err.message : "恢复失败", "err"));
    } else {
      void store.selectThread(hit.thread_id).catch((err: unknown) => pushToast(err instanceof Error ? err.message : "打开会话失败", "err"));
    }
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((index) => Math.min(totalCount - 1, index + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((index) => Math.max(0, index - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (activeIndex < filteredActions.length) {
        const action = filteredActions[activeIndex];
        if (action) runAction(action);
      } else if (activeIndex < filteredActions.length + fileHits.length) {
        const file = fileHits[activeIndex - filteredActions.length];
        if (file) openFile(file);
      } else {
        const hit = hits[activeIndex - filteredActions.length - fileHits.length];
        if (hit) openHit(hit);
      }
    }
  }

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  let rowIndex = -1;
  const rowClass = (active: boolean) => `flex h-9 w-full items-center gap-3 rounded-lg px-3 text-left text-ui transition-colors cursor-pointer ${active ? "surface-selected font-medium" : "text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`;

  return (
    <Dialog open={open} onClose={onClose} label="全局命令与搜索" size="md" className="self-start mt-12">
      <div className="overflow-hidden rounded-xl border border-[var(--border-strong)] surface-popover" onKeyDown={onKeyDown}>
        <div className="flex h-12 items-center gap-2 border-b border-[var(--border)] px-4">
          <IconSearch size={16} className="shrink-0 text-[var(--muted)]" />
          <input
            autoFocus
            value={query}
            onChange={(e) => { setQuery(e.target.value); setActiveIndex(0); }}
            placeholder="搜索会话、工作区文件或输入命令…"
            className="min-w-0 flex-1 bg-transparent text-ui text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none"
          />
          <span className="shrink-0 rounded-md border border-[var(--border)] px-2 py-1 text-2xs font-mono tabular-nums text-[var(--muted)]">{MOD_KEY}K</span>
        </div>
        <div ref={listRef} className="max-h-96 overflow-y-auto px-2 py-2">
          {filteredActions.length > 0 && (
            <>
              <div className="px-3 pb-1 text-xs text-[var(--muted)]">命令</div>
              {filteredActions.map((action) => {
                rowIndex += 1;
                const index = rowIndex;
                return (
                  <button key={action.id} type="button" data-index={index} onMouseEnter={() => setActiveIndex(index)} onClick={() => runAction(action)} className={rowClass(index === activeIndex)}>
                    <span className={`shrink-0 ${index === activeIndex ? "text-[var(--text)]" : "text-[var(--muted)]"}`}>{action.icon}</span>
                    <span className="min-w-0 flex-1 truncate">{action.label}</span>
                    {action.hint && <span className="shrink-0 rounded-md border border-[var(--border)] px-2 py-1 font-mono text-2xs tabular-nums text-[var(--muted)]">{action.hint}</span>}
                  </button>
                );
              })}
            </>
          )}
          {fileHits.length > 0 && (
            <>
              <div className="px-3 pb-1 pt-2 text-xs text-[var(--muted)]">工作区文件</div>
              {fileHits.map((file) => {
                rowIndex += 1;
                const index = rowIndex;
                return (
                  <button key={`file:${file}`} type="button" data-index={index} onMouseEnter={() => setActiveIndex(index)} onClick={() => openFile(file)} className={rowClass(index === activeIndex)}>
                    <span className={`shrink-0 ${index === activeIndex ? "text-[var(--text)]" : "text-[var(--muted)]"}`}><IconFile size={14} /></span>
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">{file}</span>
                    <span className="shrink-0 text-xs text-[var(--muted)]">预览</span>
                  </button>
                );
              })}
            </>
          )}
          {hits.length > 0 && (
            <>
              <div className="px-3 pb-1 pt-2 text-xs text-[var(--muted)]">会话</div>
              {hits.map((hit) => {
                rowIndex += 1;
                const index = rowIndex;
                const archived = hit.status === "ARCHIVED";
                return (
                  <button key={hit.thread_id} type="button" data-index={index} onMouseEnter={() => setActiveIndex(index)} onClick={() => openHit(hit)} className={rowClass(index === activeIndex)}>
                    <span className={`shrink-0 ${index === activeIndex ? "text-[var(--text)]" : "text-[var(--muted)]"}`}>{archived ? <IconRefresh size={14} /> : <IconFile size={14} />}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{hit.title}</span>
                      {hit.snippet ? <span className="block truncate text-xs text-[var(--muted)]">{hit.snippet}</span> : null}
                    </span>
                    {archived ? (
                      <span className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--panel-alt)] px-2 py-1 text-2xs tabular-nums text-[var(--muted)]">已归档 · 恢复并打开</span>
                    ) : (
                      <span className="shrink-0 text-2xs font-mono tabular-nums text-[var(--muted)]">{hit.engine}</span>
                    )}
                  </button>
                );
              })}
            </>
          )}
          {totalCount === 0 && <div className="px-3 py-4 text-center text-xs text-[var(--muted)]">没有匹配的命令或会话</div>}
          {error && <div className="px-3 pt-1 text-xs text-[var(--err)]">{error}</div>}
        </div>
      </div>
    </Dialog>
  );
}
