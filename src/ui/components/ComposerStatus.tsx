import { lazy, Suspense, useRef, useState } from "react";
import { IconBranch, IconChevronDown, IconChat, IconCheck, IconFolder, IconShieldAsk, IconShieldCheck } from "../icons";
import type { FusionUsage, QueuedMessageSummary, ThreadPermissionMode, ThreadRecord, ThreadUsage } from "../../types";
import { formatCacheUsageSummary as formatCacheUsageSummaryBase } from "../composerStatusUtils";
import { pathBaseName } from "../directoryPickerUtils";
import { formatTokenCount } from "../formatUtils";
import { effortTooltip as buildEffortTooltip, formatEffortLabel as buildEffortLabel } from "../effortUtils";
import { shallowEqual, store, useWorkbenchSelector } from "../store";
import { Collapse, Menu, Popover, Tooltip } from "./Overlay";
import { TomiaMascot } from "./TomiaMascot";

const DirectoryPickerModal = lazy(() => import("./DirectoryPickerModal").then((m) => ({ default: m.DirectoryPickerModal })));

export function isTurnActive(thread: ThreadRecord | undefined): boolean {
  return Boolean(thread && (thread.status === "RUNNING" || thread.status === "WAITING_APPROVAL" || thread.status === "WAITING_INPUT"));
}

export { formatTokenCount } from "../formatUtils";

export function formatTokens(n: number): string {
  return formatTokenCount(n);
}

export function formatCacheUsageSummary(usage: ThreadUsage): string | undefined {
  return formatCacheUsageSummaryBase(usage, formatTokens);
}

export function formatContextWindow(value?: number): string | undefined {
  return value && value > 0 ? formatTokenCount(value) : undefined;
}

export function contextWindowTooltip(value: number): string {
  return `最大上下文容量：约 ${value.toLocaleString("en-US")} tokens（单次对话可容纳的文本与代码量）`;
}

export function formatEffortLabel(effort?: string): string {
  return buildEffortLabel(effort);
}

export function effortTooltip(effort?: string): string {
  return buildEffortTooltip(effort);
}

export function ContextUsage({ usage, fallbackWindow, fusionUsage }: { usage: ThreadUsage | undefined; fallbackWindow: number | undefined; fusionUsage?: FusionUsage }) {
  if (!usage) return null;
  const leadTotal = fusionUsage ? fusionUsage.lead.input_tokens + fusionUsage.lead.output_tokens : 0;
  const sidekickTotal = fusionUsage ? fusionUsage.sidekick.input_tokens + fusionUsage.sidekick.output_tokens : 0;
  const fusionNote = fusionUsage && (leadTotal > 0 || sidekickTotal > 0)
    ? ` · 主控 ${formatTokens(leadTotal)}${fusionUsage.lead.cost_usd > 0 ? ` ($${fusionUsage.lead.cost_usd.toFixed(3)})` : ""} / 副手 ${formatTokens(sidekickTotal)}${fusionUsage.sidekick.cost_usd > 0 ? ` ($${fusionUsage.sidekick.cost_usd.toFixed(3)})` : ""}（卸载 ${Math.round((sidekickTotal / Math.max(1, leadTotal + sidekickTotal)) * 100)}%）`
    : "";
  const cacheSummary = formatCacheUsageSummaryBase(usage, formatTokens);
  const totals = `本会话累计 输入 ${formatTokens(usage.input_tokens)} / 输出 ${formatTokens(usage.output_tokens)}${usage.cost_usd > 0 ? ` · $${usage.cost_usd.toFixed(2)}` : ""}${fusionNote}${cacheSummary ? ` · ${cacheSummary}` : ""}`;
  if (usage.context_tokens === undefined) {
    return (
      <Tooltip content={totals}>
        <span tabIndex={0} className="flex items-center gap-1 text-2xs tabular-nums text-[var(--muted)]">{formatTokens(usage.input_tokens + usage.output_tokens)}</span>
      </Tooltip>
    );
  }
  const window = usage.context_window ?? fallbackWindow;
  const ratio = window ? Math.min(1, usage.context_tokens / window) : undefined;
  const color = ratio === undefined || ratio < 0.8 ? "var(--muted)" : ratio < 0.95 ? "var(--warn)" : "var(--err)";
  const tip = `上下文 ${formatTokens(usage.context_tokens)}${window ? ` / ${formatTokens(window)}` : ""} · ${totals}`;
  const circumference = 2 * Math.PI * 6;
  return (
    <Tooltip content={tip}>
      <span tabIndex={0} className="flex items-center gap-1 text-2xs tabular-nums" style={{ color }}>
        {ratio !== undefined && (
          <svg width="16" height="16" viewBox="0 0 16 16" className="-rotate-90">
            <circle cx="8" cy="8" r="6" fill="none" stroke="var(--border-strong)" strokeWidth="1.5" />
            <circle cx="8" cy="8" r="6" fill="none" stroke={color} strokeWidth="1.5" strokeLinecap="round" strokeDasharray={circumference} strokeDashoffset={circumference * (1 - ratio)} />
          </svg>
        )}
        <span>{ratio !== undefined ? `${Math.round(ratio * 100)}%` : formatTokens(usage.context_tokens)}</span>
      </span>
    </Tooltip>
  );
}

export function QueuedBar({ messages, onCancel, onPromote, idle, onResume }: {
  messages: QueuedMessageSummary[];
  onCancel: (id: string) => void | Promise<void>;
  onPromote: (id: string) => void;
  idle?: boolean;
  onResume?: () => void;
}) {
  return (
    <Collapse open={messages.length > 0}>
      <div className="mb-2 space-y-1 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 surface-card">
        {idle && onResume ? (
          <div className="flex min-h-6 items-center justify-between gap-2 text-xs">
            <span className="text-[var(--muted)]">排队消息暂未发送</span>
            <button
              type="button"
              onClick={onResume}
              className="shrink-0 rounded-md px-2 py-1 font-medium text-[var(--accent)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
            >
              继续发送队列
            </button>
          </div>
        ) : null}
        {messages.map((message, index) => (
          <div key={message.id} className="flex min-h-7 items-center gap-2 text-xs">
            <span className="shrink-0 font-mono tabular-nums text-[var(--muted)]">{index + 1}</span>
            <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">
              {message.text || `（${message.image_count} 张图片）`}
              {message.image_count > 0 && message.text ? ` · ${message.image_count} 图` : ""}
            </span>
            <button
              type="button"
              onClick={() => onPromote(message.id)}
              className="shrink-0 rounded-md px-2 py-1 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              立即插队
            </button>
            <button
              type="button"
              onClick={() => void onCancel(message.id)}
              className="shrink-0 rounded-md px-2 py-1 font-medium text-[var(--err)] transition-colors hover:bg-[var(--err-soft)] cursor-pointer"
            >
              撤回
            </button>
          </div>
        ))}
      </div>
    </Collapse>
  );
}

export function ModePermissionControls({ thread, onError, onSelected }: { thread: ThreadRecord | undefined; onError?: (message: string) => void; onSelected?: () => void }) {
  const state = useWorkbenchSelector((s) => ({ draftInteractionMode: s.draftInteractionMode, draftPermissionMode: s.draftPermissionMode }), shallowEqual);
  const interactionMode = thread ? (thread.interaction_mode ?? "code") : state.draftInteractionMode;
  const permissionMode: ThreadPermissionMode = thread ? (thread.permission_mode ?? "ask") : state.draftPermissionMode;

  function choose(mode: ThreadPermissionMode) {
    onSelected?.();
    if (!thread) {
      store.setDraftPermissionMode(mode);
      return;
    }
    void store.setThreadPermissionMode(thread.id, mode).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!onError) throw err;
      onError(message);
    });
  }

  if (interactionMode === "plan" || interactionMode === "collab") return null;

  return (
    <div className="px-1 py-1">
      <div className="px-2 pb-1 text-xs text-[var(--muted)]">执行权限</div>
      <div className="space-y-1">
        <button
          type="button"
          aria-pressed={permissionMode === "ask"}
          onClick={() => choose("ask")}
          className={`flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs font-medium transition-colors cursor-pointer ${permissionMode === "ask" ? "bg-[var(--panel-alt)] text-[var(--text)]" : "text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
        >
          <TomiaMascot name="waiting" size={18} />
          <span>询问</span>
          <span className="ml-auto text-2xs font-mono tabular-nums text-[var(--muted)]">命令需确认</span>
          {permissionMode === "ask" && <IconCheck size={12} className="shrink-0 text-[var(--accent)]" />}
        </button>
        <button
          type="button"
          aria-pressed={permissionMode === "auto"}
          onClick={() => choose("auto")}
          className={`flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs font-medium transition-colors cursor-pointer ${permissionMode === "auto" ? "bg-[var(--panel-alt)] text-[var(--text)]" : "text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
        >
          <TomiaMascot name="shield" size={18} />
          <span>自动</span>
          <span className="ml-auto text-2xs font-mono tabular-nums text-[var(--muted)]">安全项免审</span>
          {permissionMode === "auto" && <IconCheck size={12} className="shrink-0 text-[var(--accent)]" />}
        </button>
      </div>
    </div>
  );
}

export function PermissionModeButton({ thread, onError }: { thread: ThreadRecord | undefined; onError?: (message: string) => void }) {
  const state = useWorkbenchSelector((s) => ({ draftInteractionMode: s.draftInteractionMode, draftPermissionMode: s.draftPermissionMode }), shallowEqual);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const interactionMode = thread ? (thread.interaction_mode ?? "code") : state.draftInteractionMode;
  const permissionMode: ThreadPermissionMode = thread ? (thread.permission_mode ?? "ask") : state.draftPermissionMode;

  if (interactionMode === "plan" || interactionMode === "collab") return null;

  return (
    <>
      <Tooltip content={permissionMode === "auto" ? "执行权限：自动（安全项免审）" : "执行权限：询问（命令需确认）"}>
        <button
          ref={triggerRef}
          type="button"
          aria-label="切换执行权限"
          onClick={() => setOpen((v) => !v)}
          className="flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
        >
          {permissionMode === "auto"
            ? <IconShieldCheck size={14} className="shrink-0 text-[var(--ok)]" />
            : <IconShieldAsk size={14} className="shrink-0 text-[var(--muted)]" />}
          <span>{permissionMode === "auto" ? "自动" : "询问"}</span>
          <IconChevronDown size={12} className="shrink-0 text-[var(--muted)]" />
        </button>
      </Tooltip>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={triggerRef} side="top" className="w-56 p-1">
        <ModePermissionControls thread={thread} onError={onError} onSelected={() => setOpen(false)} />
      </Popover>
    </>
  );
}

export function ComposerWorkspaceControls({ thread }: { thread: ThreadRecord | undefined }) {
  const state = useWorkbenchSelector((s) => ({
    branch: s.branch,
    draftWorkspace: s.draftWorkspace,
    draftMode: s.draftMode,
    draftInteractionMode: s.draftInteractionMode,
    recentWorkspaces: s.recentWorkspaces,
  }), shallowEqual);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [copied, setCopied] = useState(false);

  if (thread) {
    if (thread.workspace_mode === "none") {
      return (
        <Tooltip content="自由对话会话，未绑定本地工作目录">
          <span tabIndex={0} className="flex h-7 min-w-0 items-center gap-2 rounded-lg px-2 text-xs text-[var(--muted)]">
            <IconChat size={14} className="shrink-0" />
            <span className="truncate">自由对话 · 无目录</span>
          </span>
        </Tooltip>
      );
    }
    const dirPath = thread.project_root || thread.cwd;
    const dirName = pathBaseName(dirPath);
    const branch = thread.workspace_mode === "worktree" ? thread.branch : state.branch;
    const isCollab = (thread.interaction_mode ?? "code") === "collab";
    const modeLabel = isCollab ? "原地串行" : thread.workspace_mode === "worktree" ? "Worktree" : "本地";

    function copyPath() {
      void navigator.clipboard?.writeText(dirPath).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      });
    }

    return (
      <>
        <Tooltip content={copied ? "已复制" : `${dirPath}（点击复制）`}>
          <button
            type="button"
            onClick={copyPath}
            className="flex h-7 min-w-0 items-center gap-2 rounded-lg px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            {copied ? <IconCheck size={14} className="shrink-0 text-[var(--ok)]" /> : <IconFolder size={14} className="shrink-0 text-[var(--muted)]" />}
            <span className="max-w-36 truncate font-mono">{copied ? "已复制" : dirName}</span>
          </button>
        </Tooltip>
        <Tooltip content={isCollab ? "协作模式严格串行原地执行，不创建 Worktree" : thread.workspace_mode === "worktree" ? "Worktree 独立分支隔离" : "本地工作目录"}>
          <span tabIndex={0} className="flex h-7 min-w-0 items-center gap-1 rounded-lg px-2 text-xs text-[var(--muted)]">
            {branch && <IconBranch size={14} className="shrink-0" />}
            {branch && <span className="max-w-28 truncate font-mono">{branch}</span>}
            {(!branch || isCollab || thread.workspace_mode === "worktree") && (
              <span className="shrink-0">{branch ? `· ${modeLabel}` : modeLabel}</span>
            )}
          </span>
        </Tooltip>
      </>
    );
  }

  const ws = state.draftWorkspace?.valid ? state.draftWorkspace : null;
  const standalone = state.draftMode === "none";
  const dirPath = ws?.path ?? "";
  const dirName = ws ? (ws.name || pathBaseName(ws.path)) : "选择目录";
  const isGit = ws ? ws.is_git : false;
  const mode = standalone ? "none" : (isGit ? state.draftMode : "project");
  const branch = standalone ? undefined : ws?.branch;
  const isCollab = state.draftInteractionMode === "collab";

  return (
    <>
      {standalone ? (
        <button
          ref={triggerRef}
          type="button"
          aria-label="选择工作目录与执行方式"
          onClick={() => setMenuOpen((v) => !v)}
          className="flex h-7 min-w-0 items-center gap-2 rounded-lg px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
        >
          <IconChat size={14} className="shrink-0 text-[var(--muted)]" />
          <span className="truncate">自由对话</span>
          <IconChevronDown size={12} className="shrink-0 text-[var(--muted)]" />
        </button>
      ) : (
        <>
          <Tooltip content={dirPath ? `${dirPath}（点击更换目录）` : "点击选择工作目录"}>
            <button
              type="button"
              aria-label="更换工作目录"
              onClick={() => setPicking(true)}
              className="flex h-7 min-w-0 items-center gap-2 rounded-lg px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconFolder size={14} className="shrink-0 text-[var(--muted)]" />
              <span className="max-w-36 truncate font-mono">{dirName}</span>
            </button>
          </Tooltip>
          <button
            ref={triggerRef}
            type="button"
            aria-label="选择工作目录与执行方式"
            onClick={() => setMenuOpen((v) => !v)}
            className="flex h-7 min-w-0 items-center gap-1 rounded-lg px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconBranch size={14} className="shrink-0 text-[var(--muted)]" />
            <span className="max-w-28 truncate font-mono">{branch ?? (mode === "worktree" ? "Worktree" : "本地")}</span>
            {branch && (isCollab || mode === "worktree") && (
              <span className="shrink-0 text-[var(--muted)]">· {isCollab ? "原地串行" : "Worktree"}</span>
            )}
            <IconChevronDown size={12} className="shrink-0 text-[var(--muted)]" />
          </button>
        </>
      )}

      <Menu
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        anchorRef={triggerRef}
        side="top"
        className="w-52"
        items={[
          { key: "none", label: "自由对话", hint: "不绑定目录", icon: <IconChat size={14} />, checked: mode === "none", onSelect: () => store.setDraftMode("none") },
          { key: "dir", label: ws ? "更换目录…" : "选择目录…", icon: <IconFolder size={14} />, onSelect: () => setPicking(true) },
          { key: "project", label: "本地", hint: "直接修改目录", checked: mode === "project", onSelect: () => { if (ws) store.setDraftMode("project"); else setPicking(true); } },
          { key: "worktree", label: "Worktree", hint: isCollab ? "协作模式严格串行原地执行，不创建 Worktree" : "独立分支隔离", icon: <IconBranch size={14} />, checked: mode === "worktree", disabled: !ws || !isGit || isCollab, onSelect: () => store.setDraftMode("worktree") },
        ]}
      />
      {picking && (
        <Suspense fallback={null}>
          <DirectoryPickerModal
            open={picking}
            initialPath={dirPath}
            recentWorkspaces={state.recentWorkspaces}
            onSelect={(res) => { store.setDraftWorkspace(res); setPicking(false); }}
            onClose={() => setPicking(false)}
          />
        </Suspense>
      )}
    </>
  );
}
