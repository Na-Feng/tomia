import { useCallback, useRef, useState } from "react";
import type { ThreadItemRecord } from "../../types";
import type { TodoItem } from "../../tool-meta";
import { groupTimelineEntries, isTodoTool, shellDisplayLabel, summarizeExploreGroup, summarizeTraceHeader, toolCategory, toolItemPath, truncateParamPreview } from "../timelineUtils";
import { formatLiveElapsed, formatSmartDuration } from "../formatUtils";
import { useNowTick, type StreamStats } from "../store";
export { groupExecutionTraces, type TurnTimelineBlock } from "../timelineUtils";
import { IconCheck, IconChevronRight, IconCopy, IconDone, IconFailed, IconImage, IconSpinner, IconThinking, IconTools, IconEdit, IconFile, IconSearch, IconTerminal, IconGlobe, type Icon, type IconSize } from "../icons";
import { Collapse, CollapseCaret, Tooltip } from "./Overlay";
import { netElapsedMs } from "./LiveTurnStatus";


function toolIcon(name: string): Icon {
  if (/^Read\b/.test(name)) return IconFile;
  if (/^(Edit|Write|MultiEdit|NotebookEdit|apply_patch|fileChange)\b/.test(name)) return IconEdit;
  if (/^(Bash|shell|exec|commandExecution)\b/i.test(name)) return IconTerminal;
  if (/^(Grep|Glob|LS|find)\b/i.test(name)) return IconSearch;
  if (/^(WebFetch|WebSearch|webSearch)\b/.test(name)) return IconGlobe;
  if (/(?:generate_image|list_image_models)\b/i.test(name)) return IconImage;
  return IconTools;
}

function statusIcon(item: ThreadItemRecord, Fallback: Icon, size: IconSize = 12) {
  if (item.data.status === "running") return <IconSpinner size={size} className="shrink-0 animate-spin text-[var(--text-secondary)]" />;
  if (item.data.status === "interrupted") return <IconFailed size={size} className="shrink-0 text-[var(--err)]" />;
  return <Fallback size={size} className="shrink-0 text-[var(--muted)]" />;
}

function previewText(item: ThreadItemRecord): string {
  return String(item.data.output_text ?? item.data.output_preview ?? item.data.input_preview ?? "");
}

export function ExploreSummaryRow({ items, cwd }: { items: ThreadItemRecord[]; cwd?: string }) {
  const [open, setOpen] = useState(false);
  const [expandedSeq, setExpandedSeq] = useState<number | null>(null);
  const running = items.some((item) => item.data.status === "running");
  const Icon = items.some((item) => toolCategory(item) === "search") ? IconSearch : IconFile;
  return (
    <div className="min-w-0 max-w-full">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
      >
        {running ? <IconSpinner size={12} className="shrink-0 animate-spin text-[var(--text-secondary)]" /> : <Icon size={12} className="shrink-0" />}
        <span className="min-w-0 flex-1 truncate">{truncateParamPreview(summarizeExploreGroup(items, cwd))}</span>
        <CollapseCaret open={open} />
      </button>
      <Collapse open={open}>
        <div className="ml-4 min-w-0 max-w-full border-l-2 border-[var(--border)] pl-3 space-y-1">
          {items.map((item) => {
            const expanded = expandedSeq === item.seq;
            const isShell = toolCategory(item) === "shell";
            const label = isShell ? shellDisplayLabel(item) : (item.data.pattern ? String(item.data.pattern) : toolItemPath(item, cwd));
            const rawCmd = isShell ? String(item.data.command ?? "") : "";
            return (
              <div key={`${item.seq}-${item.item_key ?? ""}`}>
                <button
                  type="button"
                  onClick={() => setExpandedSeq(expanded ? null : item.seq)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-2xs tabular-nums text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  {statusIcon(item, toolCategory(item) === "search" || (isShell && /搜索|目录/.test(label)) ? IconSearch : IconFile)}
                  <span className={`min-w-0 flex-1 truncate ${isShell ? "" : "font-mono"}`}>{truncateParamPreview(label)}</span>
                </button>
                <Collapse open={expanded}>
                  <div className="mb-1 space-y-1">
                    {rawCmd && <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 py-1 font-mono text-2xs text-[var(--muted)]">$ {rawCmd}</pre>}
                    <pre className="max-h-40 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-[var(--border)] bg-[var(--code-bg)] p-2 font-mono text-2xs text-[var(--text-secondary)]">{previewText(item)}</pre>
                  </div>
                </Collapse>
              </div>
            );
          })}
        </div>
      </Collapse>
    </div>
  );
}

export function TodoProgressRow({ item }: { item: ThreadItemRecord }) {
  const todos = (Array.isArray(item.data.todos) ? item.data.todos : []) as TodoItem[];
  const [open, setOpen] = useState(false);
  const done = todos.filter((todo) => todo.status === "completed").length;
  const current = todos.find((todo) => todo.status === "in_progress");
  const percent = todos.length ? Math.round(done / todos.length * 100) : 0;
  return (
    <div className="min-w-0 max-w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-2">
      <button type="button" onClick={() => setOpen((value) => !value)} className="flex w-full min-w-0 items-center gap-2 text-left text-xs text-[var(--text-secondary)] transition-colors hover:text-[var(--text)] cursor-pointer">
        {item.data.status === "running" ? <IconSpinner size={12} className="shrink-0 animate-spin" /> : <IconDone size={12} className="shrink-0 text-[var(--ok)]" />}
        <span className="shrink-0">任务进度 · 已完成 {done}/{todos.length}</span>
        {current && <span className="min-w-0 flex-1 truncate text-[var(--text)]">{current.content}</span>}
        <span className={`h-1 ${current ? "w-16 shrink-0" : "min-w-0 flex-1"} overflow-hidden rounded-full bg-[var(--border)]`}>
          <span className={`block h-full rounded-full transition-[width] ${percent === 100 ? "bg-[var(--ok)]" : "bg-[var(--brand)]"}`} style={{ width: `${percent}%` }} />
        </span>
        <CollapseCaret open={open} />
      </button>
      <Collapse open={open}>
        <div className="mt-1 space-y-1 pl-5">
          {todos.map((todo, index) => (
            <div key={`${index}-${todo.content}`} className="flex items-center gap-2 text-xs">
              {todo.status === "completed" ? <IconDone size={12} className="shrink-0 text-[var(--ok)]" /> : todo.status === "in_progress" ? <IconSpinner size={12} className="shrink-0 animate-spin text-[var(--text-secondary)]" /> : <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--muted)]" />}
              <span className={todo.status === "completed" ? "line-through text-[var(--muted)]" : todo.status === "in_progress" ? "text-[var(--text)]" : "text-[var(--text-secondary)]"}>{todo.content}</span>
            </div>
          ))}
        </div>
      </Collapse>
    </div>
  );
}

function PatchPreview({ patch }: { patch: string }) {
  return (
    <pre className="max-h-56 max-w-full overflow-x-auto rounded-md border border-[var(--border)] bg-[var(--code-bg)] font-mono text-2xs leading-5">
      {patch.split("\n").map((line, index) => {
        const add = line.startsWith("+ ");
        const del = line.startsWith("- ");
        return <div key={index} className={`px-2 whitespace-pre-wrap break-all ${add ? "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]" : del ? "bg-[var(--diff-del-bg)] text-[var(--diff-del-text)]" : "text-[var(--muted)]"}`}>{line}</div>;
      })}
    </pre>
  );
}

function EditToolRow({ item, onOpenFile }: { item: ThreadItemRecord; cwd?: string; onOpenFile?: (file: string) => void }) {
  const [open, setOpen] = useState(false);
  const file = String(item.data.file_path ?? "");
  const additions = Number(item.data.additions ?? 0);
  const deletions = Number(item.data.deletions ?? 0);
  const verb = /^Write\b/i.test(String(item.data.name ?? "")) ? "写入" : "编辑";
  const patch = String(item.data.patch_preview ?? "");
  const fallback = previewText(item);
  return (
    <div className="min-w-0 max-w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-1">
      <div className="flex h-7 min-w-0 items-center gap-2 text-xs">
        {statusIcon(item, toolIcon(String(item.data.name ?? "")))}
        <span className="shrink-0 rounded-md bg-[var(--panel-alt)] px-2 py-1 text-2xs font-mono text-[var(--text-secondary)]">{verb}</span>
        <Tooltip content={file ? "在右侧检查器查看 Diff" : undefined}>
          <button
            type="button"
            onClick={() => file && onOpenFile?.(file)}
            className="min-w-0 flex-1 truncate rounded-md px-1 text-left font-mono text-[var(--text)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
          >
            {truncateParamPreview(file || String(item.data.summary ?? item.data.name ?? "文件"))}
          </button>
        </Tooltip>
        {additions > 0 && <span className="shrink-0 rounded-md bg-[var(--ok-soft)] px-2 py-1 font-mono text-2xs tabular-nums text-[var(--ok)]">+{additions}</span>}
        {deletions > 0 && <span className="shrink-0 rounded-md bg-[var(--err-soft)] px-2 py-1 font-mono text-2xs tabular-nums text-[var(--err)]">-{deletions}</span>}
        <button type="button" aria-label="展开工具详情" onClick={() => setOpen((value) => !value)} className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
          <CollapseCaret open={open} />
        </button>
      </div>
      <Collapse open={open}>
        <div className="pb-1 pt-1">
          {patch ? <PatchPreview patch={patch} /> : <pre className="max-h-44 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-[var(--border)] bg-[var(--code-bg)] p-2 font-mono text-2xs text-[var(--text-secondary)]">{fallback}</pre>}
        </div>
      </Collapse>
    </div>
  );
}

function formatDuration(ms: unknown): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return undefined;
  return formatSmartDuration(ms, { subsecond: true });
}

function ShellToolRow({ item, liveOutput }: { item: ThreadItemRecord; liveOutput?: string }) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedOut, setCopiedOut] = useState(false);
  const running = item.data.status === "running";
  const now = useNowTick(running, 500);
  const startedAt = Date.parse(String(item.data.started_at ?? ""));
  const elapsed = Number.isFinite(startedAt) ? Math.max(0, now - startedAt) : 0;
  const command = String(item.data.command ?? item.data.summary ?? item.data.name ?? "command");
  const summaryLabel = shellDisplayLabel(item);
  const output = liveOutput ? liveOutput : String(item.data.output_text ?? "");
  const exitCode = typeof item.data.exit_code === "number" ? item.data.exit_code : undefined;
  const failed = exitCode !== undefined && exitCode !== 0;
  const showTail = (running && elapsed >= 2000 && Boolean(output.trim())) || (failed && Boolean(output.trim()));
  const open = userOpen ?? false;
  const duration = formatDuration(item.data.duration_ms) ?? (running && elapsed >= 500 ? formatDuration(elapsed) : undefined);
  const tail = output.split("\n").filter(Boolean).slice(-3).join("\n");
  const fullOutput = output || previewText(item);

  function copyCommand() {
    void navigator.clipboard?.writeText(command).then(() => {
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1200);
    });
  }

  function copyOutput() {
    if (!fullOutput) return;
    void navigator.clipboard?.writeText(fullOutput).then(() => {
      setCopiedOut(true);
      window.setTimeout(() => setCopiedOut(false), 1200);
    });
  }

  return (
    <div className={`min-w-0 max-w-full rounded-lg border px-3 py-1 ${failed ? "border-[var(--err)]/30 bg-[var(--err-soft)]/35" : "border-[var(--border)] bg-[var(--panel)]"}`}>
      <div className="flex h-7 min-w-0 items-center gap-2 text-xs">
        {statusIcon(item, toolIcon(String(item.data.name ?? "")))}
        <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">{truncateParamPreview(summaryLabel)}</span>
        {failed && <span className="shrink-0 rounded-md bg-[var(--err-soft)] px-2 py-0.5 font-mono text-2xs tabular-nums text-[var(--err)]">失败 ({exitCode})</span>}
        {duration && <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">{duration}</span>}
        <button type="button" aria-label="展开命令详情" onClick={() => setUserOpen(!open)} className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
          <CollapseCaret open={open} />
        </button>
      </div>
      {showTail && !open && <pre className={`mt-1 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border bg-[var(--sidebar)] p-2 font-mono text-2xs ${failed ? "border-[var(--err)]/25 text-[var(--err)]" : "border-[var(--border)] text-[var(--muted)]"}`}>{tail}</pre>}
      <Collapse open={open}>
        <div className="space-y-1.5 pb-1 pt-1">
          <div className="flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--code-bg)] px-2.5 py-1.5 font-mono text-2xs text-[var(--text-secondary)]">
            <span className="shrink-0 text-[var(--muted)]">$</span>
            <span className="min-w-0 flex-1 break-all">{command}</span>
            <Tooltip content={copiedCmd ? "已复制命令" : "复制命令"}>
              <button type="button" aria-label="复制命令" onClick={copyCommand} className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
                {copiedCmd ? <IconCheck size={12} className="text-[var(--ok)]" /> : <IconCopy size={12} />}
              </button>
            </Tooltip>
          </div>
          {fullOutput && (
            <div className="relative">
              <Tooltip content={copiedOut ? "已复制输出" : "复制命令输出"}>
                <button type="button" aria-label="复制命令输出" onClick={copyOutput} className="absolute right-2 top-2 flex h-6 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
                  {copiedOut ? <IconCheck size={12} className="text-[var(--ok)]" /> : <IconCopy size={12} />}
                  <span>{copiedOut ? "已复制" : "复制"}</span>
                </button>
              </Tooltip>
              <pre className="max-h-56 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-[var(--border)] bg-[var(--sidebar)] p-2 font-mono text-2xs text-[var(--text-secondary)]">{fullOutput}</pre>
            </div>
          )}
        </div>
      </Collapse>
    </div>
  );
}

function GenericToolRow({ item }: { item: ThreadItemRecord }) {
  const [open, setOpen] = useState(false);
  const input = String(item.data.input_preview ?? "");
  const output = previewText(item);
  return (
    <div className="min-w-0 max-w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-1">
      <button type="button" onClick={() => setOpen((value) => !value)} className="flex h-7 w-full min-w-0 items-center gap-2 text-left text-xs transition-colors hover:text-[var(--text)] cursor-pointer">
        {statusIcon(item, toolIcon(String(item.data.name ?? "")))}
        <span className="min-w-0 flex-1 truncate font-mono text-[var(--text-secondary)]">{truncateParamPreview(String(item.data.summary ?? item.data.name ?? "tool"))}</span>
        <CollapseCaret open={open} />
      </button>
      <Collapse open={open}>
        <div className="space-y-1 pb-1 pt-1">
          {input && <pre className="max-h-40 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-[var(--border)] bg-[var(--code-bg)] p-2 font-mono text-2xs text-[var(--text-secondary)]">{input}</pre>}
          {output && <pre className="max-h-40 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-[var(--border)] bg-[var(--code-bg)] p-2 font-mono text-2xs text-[var(--text-secondary)]">{output}</pre>}
        </div>
      </Collapse>
    </div>
  );
}

export function ThinkingRow({ text, durationMs, live, startedAt }: { text: string; durationMs?: number; live?: boolean; startedAt?: number }) {
  const [open, setOpen] = useState(false);
  const now = useNowTick(Boolean(live), 500);
  const elapsed = live && startedAt ? Math.max(0, now - startedAt) : Math.max(0, durationMs ?? 0);
  const latest = text.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
  const label = live
    ? `思考中 ${formatLiveElapsed(elapsed)}${latest ? ` · ${truncateParamPreview(latest, 120)}` : ""}`
    : `已思考 ${formatSmartDuration(elapsed, { wholeSeconds: true })}`;
  return (
    <div className="min-w-0 max-w-full">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
      >
        <IconThinking size={12} className={`shrink-0 ${live ? "animate-pulse text-[var(--text-secondary)]" : "text-[var(--muted)]"}`} />
        <span className={`min-w-0 flex-1 truncate ${live ? "shimmer-text font-medium" : ""}`}>{label}</span>
        <CollapseCaret open={open} />
      </button>
      <Collapse open={open}>
        <div className="ml-3 min-w-0 max-w-full break-words whitespace-pre-wrap border-l-2 border-[var(--border-strong)] bg-[var(--panel-alt)]/40 rounded-r-lg py-2 pl-3 pr-3 text-xs leading-5 text-[var(--muted)]">{text || latest}</div>
      </Collapse>
    </div>
  );
}

export function ToolTimelineRow({ item, cwd, liveOutput, onOpenFile }: { item: ThreadItemRecord; cwd?: string; liveOutput?: string; onOpenFile?: (file: string) => void }) {
  const category = toolCategory(item);
  if (isTodoTool(item)) return <TodoProgressRow item={item} />;
  if (category === "edit") return <EditToolRow item={item} cwd={cwd} onOpenFile={onOpenFile} />;
  if (category === "shell") return <ShellToolRow item={item} liveOutput={liveOutput} />;
  return <GenericToolRow item={item} />;
}

function approvalDetail(item: ThreadItemRecord): string {
  const request = typeof item.data.request === "object" && item.data.request !== null ? item.data.request as Record<string, unknown> : item.data;
  const detail = typeof request.detail === "object" && request.detail !== null ? request.detail as Record<string, unknown> : request;
  const input = typeof detail.input === "object" && detail.input !== null ? detail.input as Record<string, unknown> : detail;
  const command = input.command ?? detail.command;
  if (Array.isArray(command)) return command.join(" ");
  return String(command ?? detail.tool ?? detail.title ?? detail.method ?? detail.question ?? "权限详情");
}

export function ResolvedApprovalRow({ item }: { item: ThreadItemRecord }) {
  const [open, setOpen] = useState(false);
  const state = String(item.data.state ?? "DENIED");
  const approved = state === "APPROVED";
  const label = approved ? "已允许" : state === "DENIED" ? "已拒绝" : "已超时";
  return (
    <div className="min-w-0 max-w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-1">
      <button type="button" onClick={() => setOpen((value) => !value)} className="flex h-7 w-full min-w-0 items-center gap-2 text-left text-xs transition-colors hover:text-[var(--text)] cursor-pointer">
        {approved ? <IconCheck size={12} className="shrink-0 text-[var(--ok)]" /> : <IconFailed size={12} className="shrink-0 text-[var(--err)]" />}
        <span className={`shrink-0 ${approved ? "text-[var(--ok)]" : "text-[var(--err)]"}`}>{label}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[var(--muted)]">{truncateParamPreview(approvalDetail(item))}</span>
        <CollapseCaret open={open} />
      </button>
      <Collapse open={open}>
        <pre className="mt-1 max-h-44 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-[var(--border)] bg-[var(--code-bg)] p-2 font-mono text-2xs text-[var(--text-secondary)]">{JSON.stringify(item.data.request ?? item.data, null, 2)}</pre>
      </Collapse>
    </div>
  );
}

function formatDurationValue(ms: number): string {
  return formatSmartDuration(ms, { subsecond: true });
}

export function ExecutionTraceBox({
  items,
  cwd,
  threadId,
  liveToolOutputByKey,
  liveThinking,
  stats,
  onOpenFile,
}: {
  items: ThreadItemRecord[];
  cwd?: string;
  threadId?: string;
  liveToolOutputByKey?: Record<string, string>;
  liveThinking?: { text: string; startedAt: number };
  live?: boolean;
  stats?: StreamStats;
  onOpenFile?: (file: string) => void;
}) {
  const summary = summarizeTraceHeader(items, cwd, liveThinking?.text);
  const isLive = summary.running;
  const [open, setOpen] = useState(false);
  const now = useNowTick(isLive && Boolean(stats), 1000);
  const elapsed = isLive && stats ? formatLiveElapsed(netElapsedMs(stats, now, undefined)) : "";
  const stickBottomRef = useRef(true);
  const isLiveRef = useRef(isLive);
  isLiveRef.current = isLive;
  const scrollBodyRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    if (isLiveRef.current) node.scrollTop = node.scrollHeight;
    const observer = new MutationObserver(() => {
      if (isLiveRef.current && stickBottomRef.current) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, []);
  const thinkingOnly = items.length > 0 && items.every((item) => item.kind === "thinking");
  const traceBody = (
    <div
      ref={scrollBodyRef}
      onScroll={(e) => {
        const el = e.currentTarget;
        stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
      style={{ overflowAnchor: "auto" }}
      className="mt-1.5 ml-1.5 max-h-64 overflow-y-auto overscroll-contain border-l border-[var(--border)] pl-3.5 py-0.5 min-w-0 max-w-full"
    >
      <div className="space-y-1.5">
        {groupTimelineEntries(items).map((entry, index) => {
          if (entry.type === "explore") return <ExploreSummaryRow key={`explore-${index}`} items={entry.items} cwd={cwd} />;
          const item = entry.item;
          const key = `${item.seq}-${item.item_key ?? index}`;
          if (item.kind === "thinking") return <ThinkingRow key={key} text={String(item.data.text ?? "")} durationMs={Number(item.data.duration_ms ?? 0) || undefined} />;
          if (item.kind === "approval") return <ResolvedApprovalRow key={key} item={item} />;
          const liveOutput = threadId && liveToolOutputByKey ? liveToolOutputByKey[`${threadId}:${item.item_key ?? ""}`] : undefined;
          return <ToolTimelineRow key={key} item={item} cwd={cwd} liveOutput={liveOutput} onOpenFile={onOpenFile} />;
        })}
        {liveThinking?.text ? <ThinkingRow live text={liveThinking.text} startedAt={liveThinking.startedAt} /> : null}
      </div>
    </div>
  );
  if (!isLive) {
    return (
      <div className="min-w-0 max-w-full">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="group/trace -mx-2 inline-flex max-w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text-secondary)] cursor-pointer"
        >
          <IconChevronRight size={12} className={`shrink-0 transition-transform duration-150 ${open ? "rotate-90" : ""}`} />
          <span className="truncate">
            {thinkingOnly ? "思考过程" : `已执行 ${summary.stepCount} 个操作`}
            {summary.totalDurationMs > 0 ? ` · ${formatDurationValue(summary.totalDurationMs)}` : ""}
          </span>
        </button>
        <Collapse open={open}>
          {traceBody}
        </Collapse>
      </div>
    );
  }
  const isLiveThinkingOnly = Boolean(liveThinking?.text) && !items.some((item) => item.kind === "tool" && item.data.status === "running");
  const liveTitle = isLiveThinkingOnly ? "思考中" : (summary.latestSummary || "执行操作");
  const liveDetail = isLiveThinkingOnly && summary.latestSummary && summary.latestSummary !== "思考中…" ? summary.latestSummary : "";
  return (
    <div className="min-w-0 max-w-full">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="group/trace -mx-2 flex min-h-7 w-[calc(100%+1rem)] min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text-secondary)] cursor-pointer"
      >
        <IconSpinner size={12} className="shrink-0 animate-spin text-[var(--muted)]" />
        <span className={`min-w-0 truncate shimmer-text font-medium ${liveDetail ? "shrink-0" : ""}`}>{liveTitle}</span>
        {liveDetail && <span className="min-w-0 truncate text-[var(--muted)]">{liveDetail}</span>}
        {!isLiveThinkingOnly && summary.stepCount > 1 && (
          <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]/80">· {summary.stepCount} 步</span>
        )}
        <IconChevronRight size={12} className={`shrink-0 text-[var(--muted)]/70 transition-transform duration-150 group-hover/trace:text-[var(--text-secondary)] ${open ? "rotate-90" : ""}`} />
        {elapsed && (
          <span className="ml-auto shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">{elapsed}</span>
        )}
      </button>
      <Collapse open={open}>
        {traceBody}
      </Collapse>
    </div>
  );
}
