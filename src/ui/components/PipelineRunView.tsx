import { useMemo, useState } from "react";
import type { RunRecord, TaskRecord } from "../../types";
import {
  IconArrowLeft, IconBranch, IconCheck, IconCollapse, IconCopy, IconDone, IconExpand, IconFailed, IconMerge, IconPause, IconPlay, IconRefresh, IconSpinner, IconStop, IconWarning,
} from "../icons";
import { computeDagLayout } from "../pipelineLayout";
import { formatLiveElapsed, formatTokenCount } from "../formatUtils";
import { shallowEqual, store, useNowTick, useWorkbenchSelector } from "../store";
import type { RunMergeResult } from "../store";
import { Dialog, MOD_KEY, Tooltip } from "./Overlay";
import { GutterDiffView } from "./WorkspaceDiffPane";
import { MarkdownView } from "./MarkdownView";
import { MascotLoading } from "./TomiaMascot";
import { illustration } from "../mascotAssets";

function statusClass(status: RunRecord["status"]): string {
  if (status === "DONE") return "bg-[var(--ok-soft)] text-[var(--ok)]";
  if (status === "PAUSED") return "bg-[var(--warn-soft)] text-[var(--warn)]";
  if (status === "CANCELLED") return "bg-[var(--panel-alt)] text-[var(--muted)]";
  return "bg-[var(--panel-alt)] text-[var(--text-secondary)]";
}

function taskStatusClass(status: TaskRecord["status"]): string {
  if (status === "DONE") return "bg-[var(--ok-soft)] text-[var(--ok)]";
  if (status === "RUNNING") return "bg-[var(--panel-alt)] text-[var(--text-secondary)]";
  if (status === "ESCALATED" || status === "BLOCKED") return "bg-[var(--err-soft)] text-[var(--err)]";
  if (status === "CANCELLED") return "bg-[var(--panel-alt)] text-[var(--muted)]";
  return "bg-[var(--panel-alt)] text-[var(--muted)]";
}

function formatDuration(ms: number): string {
  return formatLiveElapsed(ms);
}

function shortCommit(commit?: string): string {
  return commit ? commit.slice(0, 10) : "未记录";
}

function bounceTotal(task: TaskRecord): number {
  return Object.values(task.bounces).reduce((sum, count) => sum + count, 0);
}

function taskProgress(task: TaskRecord, stages: Array<{ id: string }>): Array<{ id: string; state: "done" | "current" | "pending" }> {
  const current = stages.findIndex((stage) => stage.id === task.stage);
  return stages.map((stage, index) => ({
    id: stage.id,
    state: task.status === "DONE" || (current >= 0 && index < current) ? "done" : index === current ? "current" : "pending",
  }));
}

function RunStatusGlyph({ status }: { status: RunRecord["status"] }) {
  if (status === "RUNNING") return <IconSpinner size={14} className="shrink-0 animate-spin" />;
  if (status === "DONE") return <IconDone size={14} className="shrink-0" />;
  if (status === "PAUSED") return <IconPause size={14} className="shrink-0" />;
  return <IconFailed size={14} className="shrink-0" />;
}

function ActionButton({ label, icon, onClick, disabled, danger }: { label: string; icon: React.ReactNode; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors cursor-pointer disabled:cursor-default disabled:opacity-45 ${danger ? "border-[var(--err)]/30 text-[var(--err)] hover:bg-[var(--err-soft)]" : "border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

export function PipelineRunView() {
  const state = useWorkbenchSelector((s) => ({
    activeRunId: s.activeRunId,
    runDetail: s.runDetail,
    runDiff: s.runDiff,
    approvals: s.approvals,
    runs: s.runs,
  }), shallowEqual);
  const detail = state.runDetail;
  const running = detail?.run.status === "RUNNING";
  const now = useNowTick(running, 1000);
  const [viewMode, setViewMode] = useState<"dag" | "list">("dag");
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [mergeMode, setMergeMode] = useState<"auto" | "ff-only">("auto");
  const [merging, setMerging] = useState(false);
  const [mergeResult, setMergeResult] = useState<RunMergeResult | null>(null);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  const layout = useMemo(() => computeDagLayout((detail?.tasks ?? []).map((task) => ({
    id: task.id,
    briefId: task.brief_id ?? task.brief.id,
    depends_on: task.brief.depends_on,
    ...(task.brief.priority !== undefined ? { priority: task.brief.priority } : {}),
  }))), [detail?.tasks]);

  if (!detail || detail.run.id !== state.activeRunId) {
    return <MascotLoading label="正在加载运行详情..." className="flex-1" />;
  }

  const { run, tasks, pipeline } = detail;
  const doneCount = tasks.filter((task) => task.status === "DONE").length;
  const runningCount = tasks.filter((task) => task.status === "RUNNING").length;
  const escalated = tasks.filter((task) => task.status === "ESCALATED" || task.status === "BLOCKED");
  const runMascot = escalated.length > 0 && run.status === "RUNNING"
    ? "state-alert"
    : run.status === "RUNNING"
      ? "state-coding"
      : run.status === "DONE"
        ? "scene-crown"
        : run.status === "PAUSED"
          ? "scene-coffee"
          : run.status === "CANCELLED"
            ? "state-sleep"
            : "state-wave";
  const endTime = run.finished_at ? Date.parse(run.finished_at) : now;
  const elapsed = formatDuration(endTime - Date.parse(run.created_at));
  const totalTokens = run.spend.input_tokens + run.spend.output_tokens;
  const budgetRatio = run.budget.max_usd ? Math.min(1, run.spend.usd / run.budget.max_usd) : 0;

  async function runControl(action: "pause" | "resume" | "cancel") {
    setActionBusy(action);
    try {
      await store.runAction(action, run.id);
    } finally {
      setActionBusy(null);
    }
  }

  async function refresh() {
    setActionBusy("refresh");
    try {
      await Promise.all([store.loadRunDetail(run.id), store.loadRunDiff(run.id)]);
    } finally {
      setActionBusy(null);
    }
  }

  async function openReport() {
    setActionBusy("report");
    try {
      await store.loadRunReport(run.id);
      store.setInspectorOpen(true);
    } finally {
      setActionBusy(null);
    }
  }

  async function confirmMerge() {
    setMerging(true);
    setMergeError(null);
    setMergeResult(null);
    try {
      const result = await store.mergeRun(run.id, mergeMode);
      setMergeResult(result);
      if (result.status === "merged") window.setTimeout(() => setMergeDialogOpen(false), 1200);
    } catch (error) {
      setMergeError(error instanceof Error ? error.message : String(error));
    } finally {
      setMerging(false);
    }
  }

  function taskCard(task: TaskRecord, absolute?: { left: number; top: number; width: number; height: number }) {
    const pending = detail?.approvals.filter((approval) => approval.task_id === task.id || approval.worker_id === task.worker_id).length ?? 0;
    const waiting = detail?.waiting_reasons[task.id];
    const bounces = bounceTotal(task);
    const body = (
      <>
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="truncate font-mono text-xs font-semibold">{task.brief_id ?? task.brief.id}</span>
          <span className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-2xs tabular-nums ${taskStatusClass(task.status)}`}>{task.status}</span>
        </div>
        <div className="min-w-0 truncate text-xs font-medium text-[var(--text)]">{task.brief.title}</div>
        <div className="flex min-w-0 items-center gap-1">
          {taskProgress(task, pipeline.stages).map((stage) => (
            <span key={stage.id} className={`h-1.5 min-w-0 flex-1 rounded-full ${stage.state === "done" ? "bg-[var(--ok)]" : stage.state === "current" ? "bg-[var(--link)] animate-pulse" : "bg-[var(--border)]"}`} />
          ))}
        </div>
        <div className="flex min-w-0 items-center justify-between gap-1 font-mono text-2xs tabular-nums text-[var(--muted)]">
          <span className="truncate">{task.stage}</span>
          {bounces > 0 && <span>回环 {bounces}</span>}
        </div>
        {(waiting || pending > 0) && (
          <div className="flex min-w-0 items-center gap-1 text-2xs font-mono tabular-nums text-[var(--warn)]">
            {pending > 0 && <span className="rounded-full bg-[var(--warn-soft)] px-1.5 py-0.5">审批 {pending}</span>}
            {waiting && <span className="truncate">{waiting}</span>}
          </div>
        )}
      </>
    );
    const statusEdge = task.status === "RUNNING" ? "border-[var(--link)]/45" : task.status === "DONE" ? "border-[var(--ok)]/35" : task.status === "ESCALATED" || task.status === "BLOCKED" ? "border-[var(--err)]/45" : "border-[var(--border)]";
    const cls = `flex min-w-0 flex-col justify-between gap-1 rounded-xl border ${statusEdge} bg-[var(--panel)] p-2 text-left surface-card transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--hover)] cursor-pointer`;
    if (absolute) {
      return (
        <button key={task.id} type="button" onClick={() => void store.selectTask(task.id, run.id)} style={{ left: absolute.left, top: absolute.top, width: absolute.width, height: absolute.height }} className={`absolute h-24 ${cls}`}>
          {body}
        </button>
      );
    }
    return (
      <button key={task.id} type="button" onClick={() => void store.selectTask(task.id, run.id)} className={`w-full ${cls}`}>
        {body}
      </button>
    );
  }

  const listView = (
    <div className="space-y-4">
      {layout.layers.map((layer, index) => (
        <div key={index} className="space-y-2">
          <div className="font-mono text-2xs tabular-nums text-[var(--muted)]">第 {index + 1} 层</div>
          <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
            {layer.map((id) => {
              const task = tasks.find((item) => item.id === id);
              return task ? taskCard(task) : null;
            })}
          </div>
        </div>
      ))}
      {layout.cycleIds.length > 0 && <div className="rounded-lg bg-[var(--warn-soft)] p-2 text-xs text-[var(--warn)]">检测到依赖环，相关节点已放入末尾层级。</div>}
      {layout.missingDeps.length > 0 && <div className="rounded-lg bg-[var(--warn-soft)] p-2 text-xs text-[var(--warn)]">存在 {layout.missingDeps.length} 个缺失依赖。</div>}
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-[var(--bg)]">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-4 md:px-6">
        <section className="rounded-2xl border border-[var(--border)] bg-[var(--panel)] p-4 space-y-4 surface-card">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <img src={illustration(runMascot)} width={40} height={40} alt="" className={runMascot === "state-coding" ? "animate-mascot-float" : undefined} />
                <span className={`flex h-6 items-center gap-1 rounded-full px-2 text-xs font-medium ${statusClass(run.status)}`}>
                  <RunStatusGlyph status={run.status} />
                  {run.status}
                </span>
                <span className="font-mono text-base font-semibold">{run.id}</span>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--muted)]">
                <span className="flex min-w-0 items-center gap-1 font-mono"><IconBranch size={14} className="shrink-0" />{run.integration_branch}</span>
                <span className="font-mono">base {shortCommit(run.base_commit)}</span>
                <span>耗时 {elapsed}</span>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {run.status === "RUNNING" && <ActionButton label={actionBusy === "pause" ? "暂停中" : "暂停"} icon={<IconPause size={14} />} disabled={actionBusy !== null} onClick={() => void runControl("pause")} />}
              {run.status === "PAUSED" && <ActionButton label={actionBusy === "resume" ? "继续中" : "继续"} icon={<IconPlay size={14} />} disabled={actionBusy !== null} onClick={() => void runControl("resume")} />}
              {(run.status === "RUNNING" || run.status === "PAUSED") && <ActionButton label="取消" icon={<IconStop size={14} />} danger disabled={actionBusy !== null} onClick={() => void runControl("cancel")} />}
              <ActionButton label="刷新" icon={<IconRefresh size={14} className={actionBusy === "refresh" ? "animate-spin" : ""} />} disabled={actionBusy !== null} onClick={() => void refresh()} />
              <ActionButton label="查看报告" icon={<IconCopy size={14} />} disabled={actionBusy !== null} onClick={() => void openReport()} />
              <button
                type="button"
                disabled={run.status === "RUNNING" || doneCount === 0}
                onClick={() => { setMergeResult(null); setMergeError(null); setMergeDialogOpen(true); }}
                className="flex h-8 items-center gap-1.5 rounded-lg bg-[var(--ok)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer disabled:cursor-default disabled:opacity-45"
              >
                <IconMerge size={14} />
                <span>合入当前分支</span>
              </button>
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-4">
            <div className="rounded-xl border border-[var(--border)] bg-[var(--panel-alt)]/65 p-3 surface-card"><div className="font-mono text-2xs tabular-nums text-[var(--muted)]">已集成</div><div className="text-lg font-semibold text-[var(--ok)]">{doneCount}/{tasks.length}</div></div>
            <div className="rounded-xl border border-[var(--border)] bg-[var(--panel-alt)]/65 p-3 surface-card"><div className="font-mono text-2xs tabular-nums text-[var(--muted)]">运行中</div><div className="text-lg font-semibold text-[var(--link)]">{runningCount}</div></div>
            <div className="rounded-xl border border-[var(--border)] bg-[var(--panel-alt)]/65 p-3 surface-card"><div className="font-mono text-2xs tabular-nums text-[var(--muted)]">待审批</div><div className="text-lg font-semibold text-[var(--warn)]">{detail.approvals.length}</div></div>
            <div className="rounded-xl border border-[var(--border)] bg-[var(--panel-alt)]/65 p-3 surface-card"><div className="font-mono text-2xs tabular-nums text-[var(--muted)]">异常</div><div className="text-lg font-semibold text-[var(--err)]">{escalated.length}</div></div>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap justify-between gap-2 font-mono text-2xs tabular-nums text-[var(--muted)]">
              <span>${run.spend.usd.toFixed(4)}{run.budget.max_usd ? ` / $${run.budget.max_usd.toFixed(2)}` : ""}</span>
              <span>{formatTokenCount(totalTokens)} tokens · {run.spend.turns}{run.budget.max_turns ? `/${run.budget.max_turns}` : ""} turns</span>
            </div>
            {run.budget.max_usd !== undefined && (
              <div className="h-1.5 overflow-hidden rounded-full bg-[var(--panel-alt)]">
                <div style={{ width: `${Math.round(budgetRatio * 100)}%` }} className={`h-full rounded-full ${budgetRatio > 0.85 ? "bg-[var(--err)]" : "bg-[var(--brand)]"}`} />
              </div>
            )}
          </div>
        </section>

        {(detail.approvals.length > 0 || escalated.length > 0) && (
          <section className="rounded-2xl border border-[var(--warn)]/25 bg-[var(--warn-soft)]/55 p-3 surface-card">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2 text-ui text-[var(--warn)]">
                <IconWarning size={16} className="shrink-0" />
                <span>{detail.approvals.length} 项待审批/提问 · {escalated.length} 个任务需要人工恢复</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[...new Set([
                  ...detail.approvals.map((approval) => approval.task_id).filter((id): id is string => Boolean(id)),
                  ...escalated.map((task) => task.id),
                ])].slice(0, 4).map((taskId) => (
                  <button key={taskId} type="button" onClick={() => void store.selectTask(taskId, run.id)} className="h-7 rounded-lg bg-[var(--panel)] px-2 text-xs font-medium text-[var(--warn)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
                    前往处理 {tasks.find((task) => task.id === taskId)?.brief_id ?? taskId}
                  </button>
                ))}
              </div>
            </div>
          </section>
        )}

        <section className="rounded-2xl border border-[var(--border)] bg-[var(--panel)] p-3 space-y-3 surface-card">
          <div className="flex items-center justify-between gap-2">
            <div className="text-ui font-semibold">任务拓扑</div>
            <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] p-0.5">
              {(["dag", "list"] as const).map((mode) => (
                <button key={mode} type="button" onClick={() => setViewMode(mode)} className={`h-6 rounded-md px-2 text-xs font-medium transition-colors cursor-pointer ${viewMode === mode ? "bg-[var(--panel)] text-[var(--text)] surface-card" : "text-[var(--muted)] hover:text-[var(--text)]"}`}>
                  {mode === "dag" ? "DAG" : "列表"}
                </button>
              ))}
            </div>
          </div>

          {viewMode === "list" ? listView : (
            <>
              <div className="hidden overflow-x-auto md:block">
                <div className="relative min-w-0" style={{ width: layout.width, height: layout.height }}>
                  <svg className="pointer-events-none absolute inset-0" width={layout.width} height={layout.height}>
                    {layout.edges.map((edge) => {
                      const upstream = tasks.find((task) => task.id === edge.from);
                      const activeEdge = upstream?.status === "DONE" || upstream?.status === "RUNNING";
                      return <path key={`${edge.from}-${edge.to}`} d={edge.path} stroke={activeEdge ? "var(--link)" : "var(--border-strong)"} strokeWidth={1.5} fill="none" />;
                    })}
                  </svg>
                  {layout.layers.flat().map((id) => {
                    const task = tasks.find((item) => item.id === id);
                    const node = layout.nodes[id];
                    return task && node ? taskCard(task, { left: node.x, top: node.y, width: node.width, height: node.height }) : null;
                  })}
                </div>
              </div>
              <div className="md:hidden">{listView}</div>
            </>
          )}
        </section>
      </div>

      <Dialog open={mergeDialogOpen} onClose={() => setMergeDialogOpen(false)} label="合入流水线运行" size="sm">
        <div className="rounded-2xl border border-[var(--border-strong)] p-4 space-y-4 surface-popover">
          <div className="space-y-1">
            <div className="text-base font-semibold">合入流水线运行</div>
            <div className="text-ui text-[var(--muted)]">将把集成分支 <code className="font-mono text-xs">{run.integration_branch}</code> 合入当前开发分支。请先在目标分支保存或提交全部改动。</div>
          </div>
          <div className="grid gap-2">
            {([
              ["auto", "自动合入 (优先快进)", "先尝试快进；无法快进时创建合并提交"],
              ["ff-only", "仅快进 (--ff-only)", "只有目标分支可直接快进时才合入"],
            ] as const).map(([mode, label, hint]) => (
              <button key={mode} type="button" onClick={() => setMergeMode(mode)} className={`rounded-xl border p-3 text-left transition-colors cursor-pointer ${mergeMode === mode ? "border-[var(--border-strong)] bg-[var(--panel-alt)]" : "border-[var(--border)] hover:bg-[var(--hover)]"}`}>
                <div className="text-ui font-medium">{label}</div>
                <div className="text-xs text-[var(--muted)]">{hint}</div>
              </button>
            ))}
          </div>
          {mergeResult && (
            <div className={`rounded-xl p-3 text-ui ${mergeResult.status === "merged" ? "bg-[var(--ok-soft)] text-[var(--ok)]" : mergeResult.status === "dirty" ? "bg-[var(--warn-soft)] text-[var(--warn)]" : "bg-[var(--err-soft)] text-[var(--err)]"}`}>
              {mergeResult.status === "merged" ? `已合入 ${mergeResult.branch}${mergeResult.commit ? ` · ${mergeResult.commit.slice(0, 10)}` : ""}` : mergeResult.message ?? (mergeResult.status === "dirty" ? "工作区存在未提交改动" : "合入冲突")}
            </div>
          )}
          {mergeError && <div className="rounded-xl bg-[var(--err-soft)] p-3 text-ui text-[var(--err)]">{mergeError}</div>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setMergeDialogOpen(false)} className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] cursor-pointer">关闭</button>
            <button type="button" disabled={merging} onClick={() => void confirmMerge()} className="flex h-8 items-center gap-1.5 rounded-lg bg-[var(--ok)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer disabled:opacity-45">
              {merging ? <IconSpinner size={14} className="animate-spin" /> : <IconCheck size={14} />}
              <span>{merging ? "合入中..." : "确认合入"}</span>
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

export function PipelineRunInspector({ variant, maximized }: { variant: "panel" | "drawer"; maximized: boolean }) {
  const state = useWorkbenchSelector((s) => ({
    activeRunId: s.activeRunId,
    runDetail: s.runDetail,
    runDiff: s.runDiff,
    runDiffSelectedFile: s.runDiffSelectedFile,
    runReport: s.runReport,
  }), shallowEqual);
  const [tab, setTab] = useState<"diff" | "report">("diff");
  const [copied, setCopied] = useState(false);
  const runId = state.activeRunId;
  const detail = state.runDetail;
  const diff = state.runDiff;
  const report = state.runReport?.runId === runId ? state.runReport : null;

  async function copyReport() {
    if (!report) return;
    await navigator.clipboard.writeText(report.markdown);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  }

  return (
    <>
      <div className="flex h-12 items-center justify-between gap-2 border-b border-[var(--border)] px-2">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          {maximized && (
            <button type="button" onClick={() => store.setInspectorMaximized(false)} className="flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
              <IconArrowLeft size={14} />
              <span>回对话</span>
            </button>
          )}
          {(["diff", "report"] as const).map((key) => (
            <button key={key} type="button" onClick={() => setTab(key)} className={`min-w-0 flex-1 rounded-lg px-1.5 py-1.5 text-center text-xs font-medium transition-colors cursor-pointer ${tab === key ? "bg-[var(--bg)] text-[var(--text)] ring-1 ring-[var(--border)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}>
              {key === "diff" ? "汇总 Diff" : "运行报告"}
            </button>
          ))}
        </div>
        {variant === "panel" && (
          <Tooltip content={maximized ? "恢复分栏" : "全宽展开"} shortcut={`${MOD_KEY}⇧M`} side="bottom">
            <button type="button" aria-label={maximized ? "恢复分栏" : "全宽展开"} onClick={() => store.toggleInspectorMaximized()} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
              {maximized ? <IconCollapse size={14} /> : <IconExpand size={14} />}
            </button>
          </Tooltip>
        )}
      </div>

      {tab === "diff" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="max-h-48 overflow-y-auto border-b border-[var(--border)] p-2 space-y-0.5">
            <button type="button" onClick={() => runId && void store.loadRunDiff(runId)} className={`flex h-8 w-full items-center rounded-lg px-2.5 text-left text-xs font-medium transition-colors cursor-pointer ${state.runDiffSelectedFile === null ? "surface-selected font-medium" : "hover:bg-[var(--hover)]"}`}>全部文件</button>
            {(diff?.files ?? []).map((file) => (
              <button key={file.path} type="button" onClick={() => runId && void store.loadRunDiff(runId, file.path)} className={`flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2.5 text-left font-mono text-xs transition-colors cursor-pointer ${state.runDiffSelectedFile === file.path ? "surface-selected font-medium" : "hover:bg-[var(--hover)]"}`}>
                <span className="min-w-0 truncate">{file.path}</span>
                <span className="shrink-0 font-mono text-2xs tabular-nums"><span className="text-[var(--ok)]">+{file.additions}</span> <span className="text-[var(--err)]">-{file.deletions}</span></span>
              </button>
            ))}
          </div>
          <div className="flex-1 overflow-auto bg-[var(--bg)]">
            {diff?.diff ? <GutterDiffView text={diff.diff} /> : <div className="p-6 text-center text-xs text-[var(--muted)]">暂无运行汇总 Diff</div>}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-end gap-1.5 border-b border-[var(--border)] px-2 py-2">
            <button type="button" onClick={() => runId && void store.loadRunReport(runId)} className="flex h-7 items-center gap-1 rounded-lg border border-[var(--border)] px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
              <IconRefresh size={14} />
              <span>生成 / 刷新报告</span>
            </button>
            <button type="button" disabled={!report} onClick={() => void copyReport()} className="flex h-7 items-center gap-1 rounded-lg border border-[var(--border)] px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer disabled:opacity-45">
              {copied ? <IconDone size={14} /> : <IconCopy size={14} />}
              <span>{copied ? "已复制" : "复制 Markdown"}</span>
            </button>
          </div>
          <div className="flex-1 overflow-y-auto bg-[var(--bg)] px-4 py-4">
            {report?.markdown ? <MarkdownView text={report.markdown} /> : detail?.report_markdown ? <MarkdownView text={detail.report_markdown} /> : <div className="p-6 text-center text-xs text-[var(--muted)]">尚未生成运行报告</div>}
          </div>
        </div>
      )}
    </>
  );
}
