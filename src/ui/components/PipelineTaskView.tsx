import { lazy, Suspense, useMemo, useState } from "react";
import type { ApprovalRecord, ThreadItemRecord, ThreadRecord, WorkerRecord } from "../../types";
import {
  IconShieldLock, IconBranch, IconCheck, IconClose, IconDone, IconFailed, IconShieldCheck, IconModeCode, IconQueue, IconRetry, IconSkip, IconSteer, IconStop, IconWarning,
} from "../icons";
import { shallowEqual, store, useWorkbenchSelector } from "../store";
import type { WorkerQueueMessage } from "../store";
import { groupExecutionTraces, resolvePendingApprovalQueue } from "../timelineUtils";
import { ExecutionTraceBox } from "./ToolTimeline";
import { LiveTurnStatus } from "./LiveTurnStatus";
import { MarkdownView } from "./MarkdownView";
import { MascotEmpty } from "./TomiaMascot";

const QuestionCard = lazy(() => import("./QuestionCard").then((m) => ({ default: m.QuestionCard })));

function statusClass(status: string): string {
  if (status === "DONE") return "bg-[var(--ok-soft)] text-[var(--ok)]";
  if (status === "ESCALATED" || status === "BLOCKED") return "bg-[var(--err-soft)] text-[var(--err)]";
  if (status === "RUNNING") return "bg-[var(--panel-alt)] text-[var(--text-secondary)]";
  return "bg-[var(--panel-alt)] text-[var(--muted)]";
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function approvalSummary(approval: ApprovalRecord): string {
  const request = approval.request as Record<string, unknown>;
  const detail = typeof request.detail === "object" && request.detail !== null ? request.detail as Record<string, unknown> : request;
  const input = typeof detail.input === "object" && detail.input !== null ? detail.input as Record<string, unknown> : detail;
  const command = input.command ?? detail.command ?? detail.tool ?? detail.title ?? detail.method ?? detail.question;
  return Array.isArray(command) ? command.join(" ") : String(command ?? "权限详情");
}

function payloadSummary(payload: Record<string, unknown>): string {
  const candidates = [payload.message, payload.status, payload.stage, payload.verdict, payload.error, payload.reason];
  const found = candidates.find((value) => typeof value === "string" && value.trim());
  if (found) return String(found);
  const text = JSON.stringify(payload);
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

function bounceTotal(value: Record<string, number>): number {
  return Object.values(value).reduce((sum, count) => sum + count, 0);
}

function noticeCardClass(kind: string, passed?: boolean): string {
  if (kind === "error") return "border-[var(--err)]/30 bg-[var(--err-soft)] text-[var(--err)]";
  if (passed === true || kind === "integration_result") return "border-[var(--border)] bg-[var(--panel)] text-[var(--text-secondary)]";
  if (passed === false) return "border-[var(--err)]/30 bg-[var(--err-soft)] text-[var(--err)]";
  return "border-[var(--border)] bg-[var(--panel)] text-[var(--text-secondary)]";
}

function NoticeRow({ item }: { item: ThreadItemRecord }) {
  const kind = String(item.data.kind ?? "notice");
  const message = asText(item.data.message);
  if (kind === "stage_started") {
    return (
      <div className="flex items-center gap-2 py-1">
        <div className="h-px min-w-0 flex-1 bg-[var(--border)]" />
        <span className="rounded-full bg-[var(--panel-alt)] px-3 py-1 text-xs font-medium text-[var(--text-secondary)]">
          {String(item.data.stage ?? "阶段")} · {String(item.data.role ?? "")} · {String(item.data.engine ?? "")}{item.data.model ? ` / ${String(item.data.model)}` : ""} · 第 {String(item.data.round ?? 1)} 轮
        </span>
        <div className="h-px min-w-0 flex-1 bg-[var(--border)]" />
      </div>
    );
  }
  if (kind === "gate_result") {
    const passed = item.data.passed === true;
    const failed = Array.isArray(item.data.failed_checks) ? item.data.failed_checks.map(String) : [];
    return (
      <div className={`rounded-xl border p-3 text-ui ${noticeCardClass(kind, passed)}`}>
        <div className="flex items-center gap-2 font-medium">
          {passed ? <IconShieldCheck size={14} className="text-[var(--ok)]" /> : <IconFailed size={14} className="text-[var(--err)]" />}
          <span>{passed ? "门禁通过" : "门禁未通过"} · 测试数 {String(item.data.test_count ?? 0)}</span>
        </div>
        {failed.length > 0 && <div className="mt-1 font-mono text-xs">失败检查：{failed.join("、")}</div>}
      </div>
    );
  }
  if (kind === "review_verdict") {
    const approve = item.data.verdict === "approve";
    return (
      <div className={`rounded-xl border p-3 text-ui ${noticeCardClass(kind, approve)}`}>
        <div className="flex items-center gap-2 font-medium">
          {approve ? <IconDone size={14} className="text-[var(--ok)]" /> : <IconWarning size={14} className="text-[var(--warn)]" />}
          <span>{approve ? "审查通过" : "审查要求修改"} · {String(item.data.findings_count ?? 0)} 项发现</span>
        </div>
        {message && <div className="mt-1 text-xs text-[var(--muted)]">{message}</div>}
      </div>
    );
  }
  if (kind === "integration_result") {
    const status = String(item.data.status ?? "");
    return (
      <div className={`rounded-xl border p-3 text-ui ${status === "merged" ? "border-[var(--border)] bg-[var(--panel)] text-[var(--text-secondary)]" : "border-[var(--err)]/30 bg-[var(--err-soft)] text-[var(--err)]"}`}>
        <div className="font-medium">{status === "merged" ? "集成完成" : status === "conflict" ? "集成冲突" : "集成失败"}</div>
        {message && <div className="mt-1 text-xs text-[var(--muted)]">{message}</div>}
      </div>
    );
  }
  return (
    <div className={`rounded-xl border p-3 text-ui whitespace-pre-wrap ${noticeCardClass(kind)}`}>
      {message || JSON.stringify(item.data)}
    </div>
  );
}

function PendingApprovalCard({ item, deciding, queuedCount = 0, onDecide }: { item: ThreadItemRecord; deciding: boolean; queuedCount?: number; onDecide: (approved: boolean) => void }) {
  const approvalId = String(item.data.approval_id ?? "");
  const kind = String(item.data.kind ?? "permission");
  const request = typeof item.data.request === "object" && item.data.request !== null ? item.data.request as Record<string, unknown> : {};
  const pseudoApproval = { request } as ApprovalRecord;
  const detail = approvalSummary(pseudoApproval);
  return (
    <div id={`approval-${approvalId}`} className="rounded-xl border border-[var(--warn)]/40 bg-[var(--warn-soft)] p-3 text-ui space-y-2">
      <div className="flex items-start gap-2">
        <IconShieldLock size={16} className="mt-1 shrink-0 text-[var(--warn)]" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-[var(--text)]">{kind === "escalation" ? "任务升级需要你决策" : "权限审批"}</div>
            {queuedCount > 0 && <span className="rounded-full bg-[var(--panel)] px-2 py-0.5 text-xs font-medium text-[var(--warn)]">后续 {queuedCount} 项</span>}
          </div>
          <div className="mt-1 whitespace-pre-wrap break-all font-mono text-xs text-[var(--text-secondary)]">{detail}</div>
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" disabled={deciding} onClick={() => onDecide(false)} className="flex h-7 items-center gap-1 rounded-lg border border-[var(--border)] px-2 text-xs font-medium text-[var(--err)] transition-colors hover:bg-[var(--err-soft)] cursor-pointer disabled:opacity-45">
          <IconClose size={12} />
          <span>拒绝</span>
        </button>
        <button type="button" disabled={deciding} onClick={() => onDecide(true)} className="flex h-7 items-center gap-1 rounded-lg bg-[var(--ok)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer disabled:opacity-45">
          <IconCheck size={12} />
          <span>允许</span>
        </button>
      </div>
    </div>
  );
}

function pseudoThread(taskId: string, streamKey: string, title: string, worker: WorkerRecord | undefined, worktree: string, baseCommit: string, createdAt: string): ThreadRecord {
  const waiting = worker?.status === "WAITING_APPROVAL" || worker?.status === "WAITING_INPUT";
  return {
    id: streamKey,
    title,
    engine: worker?.engine ?? "codex",
    workspace_mode: "worktree",
    cwd: worktree,
    base_commit: baseCommit,
    worker_id: worker?.id ?? `worker-${taskId}`,
    status: waiting && (worker?.status === "WAITING_APPROVAL" || worker?.status === "WAITING_INPUT") ? worker.status : "RUNNING",
    created_at: createdAt,
    updated_at: createdAt,
  };
}

export function PipelineTaskView() {
  const state = useWorkbenchSelector((s) => ({
    activeTaskId: s.activeTaskId,
    taskDetail: s.taskDetail,
    itemsByThread: s.itemsByThread,
    liveDeltaByThread: s.liveDeltaByThread,
    liveThinkingByThread: s.liveThinkingByThread,
    livePhaseByThread: s.livePhaseByThread,
    liveToolOutputByKey: s.liveToolOutputByKey,
    streamStatsByThread: s.streamStatsByThread,
    approvals: s.approvals,
    workers: s.workers,
  }), shallowEqual);
  const [tab, setTab] = useState<"stream" | "brief">("stream");
  const [inputText, setInputText] = useState("");
  const [sending, setSending] = useState(false);
  const [controlMsg, setControlMsg] = useState<string | null>(null);
  const [controlErr, setControlErr] = useState<string | null>(null);
  const [queueItems, setQueueItems] = useState<WorkerQueueMessage[] | null>(null);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [decidingId, setDecidingId] = useState<string | null>(null);

  const detail = state.taskDetail;
  const streamKey = detail?.stream_key ?? "";
  const items = useMemo(() => detail ? state.itemsByThread[streamKey] ?? detail.items : [], [detail, state.itemsByThread, streamKey]);

  if (!detail || detail.task.id !== state.activeTaskId) return <div className="flex flex-1 items-center justify-center text-ui text-[var(--muted)]">正在加载任务详情...</div>;
  const { task } = detail;
  const briefId = task.brief_id ?? task.brief.id;
  const activeWorker = detail.workers.find((worker) => worker.id === task.worker_id) ?? detail.workers.at(-1);
  const workerThread = pseudoThread(task.id, streamKey, task.brief.title, activeWorker, task.worktree, task.base_commit, task.started_at ?? detail.events[0]?.ts ?? new Date().toISOString());
  const bounces = bounceTotal(task.bounces);
  const taskApprovals = state.approvals.filter((approval) => approval.state === "PENDING" && (
    approval.task_id === task.id || approval.worker_id === task.worker_id || detail.workers.some((worker) => worker.id === approval.worker_id)
  ));
  const existingApprovalIds = new Set(items.filter((item) => item.kind === "approval").map((item) => String(item.data.approval_id ?? "")));
  const missingApprovalItems: ThreadItemRecord[] = taskApprovals.filter((approval) => !existingApprovalIds.has(approval.id)).map((approval, index) => ({
    seq: 900000 + index,
    thread_id: streamKey,
    kind: "approval",
    created_at: approval.created_at,
    data: {
      approval_id: approval.id,
      kind: approval.kind,
      request: approval.request,
      state: approval.state,
    },
  }));
  const displayItems = [...items, ...missingApprovalItems];
  const pendingQueue = resolvePendingApprovalQueue(displayItems);
  const visibleDisplayItems = displayItems.filter((item) => !pendingQueue.queuedSeqs.has(item.seq));
  const blocks = groupExecutionTraces(visibleDisplayItems);
  const liveDelta = state.liveDeltaByThread[streamKey] ?? "";
  const liveThinking = state.liveThinkingByThread[streamKey];
  const livePhase = state.livePhaseByThread[streamKey];
  const stats = state.streamStatsByThread[streamKey] ?? (task.status === "RUNNING" ? { startedAt: Date.parse(task.started_at ?? detail.events[0]?.ts ?? new Date().toISOString()), pausedMs: 0, estTokens: 0 } : undefined);

  async function decide(approvalId: string, approved: boolean) {
    setDecidingId(approvalId);
    try {
      await store.decideApproval(approvalId, approved);
    } finally {
      setDecidingId(null);
    }
  }

  async function taskAction(action: "retry" | "skip") {
    setControlErr(null);
    setControlMsg(null);
    try {
      await store.taskAction(action, task.id);
      setControlMsg(action === "retry" ? "已请求重试当前阶段" : "已请求跳过任务");
    } catch (error) {
      setControlErr(error instanceof Error ? error.message : String(error));
    }
  }

  async function handoff() {
    setHandoffBusy(true);
    setControlErr(null);
    try {
      await store.handoffTaskToThread(task.id);
    } catch (error) {
      setControlErr(error instanceof Error ? error.message : String(error));
      setHandoffBusy(false);
    }
  }

  async function sendWorker(delivery: "queue" | "steer") {
    if (!activeWorker || !inputText.trim() || sending) return;
    setSending(true);
    setControlErr(null);
    setControlMsg(null);
    try {
      await store.sendWorkerMessage(activeWorker.id, inputText.trim(), delivery);
      setInputText("");
      setControlMsg(delivery === "steer" ? "插话已发送" : "消息已加入队列");
    } catch (error) {
      setControlErr(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  }

  async function interruptWorker() {
    if (!activeWorker) return;
    setControlErr(null);
    try {
      await store.interruptWorker(activeWorker.id);
      setControlMsg("中断请求已发送");
    } catch (error) {
      setControlErr(error instanceof Error ? error.message : String(error));
    }
  }

  async function loadQueue() {
    if (!activeWorker) return;
    try {
      setQueueItems(await store.listWorkerQueue(activeWorker.id));
    } catch (error) {
      setControlErr(error instanceof Error ? error.message : String(error));
    }
  }

  async function resolveUncertain(id: string, action: "retry" | "drop") {
    try {
      await store.resolveUncertainMessage(id, action);
      await loadQueue();
    } catch (error) {
      setControlErr(error instanceof Error ? error.message : String(error));
    }
  }

  function renderItem(item: ThreadItemRecord) {
    if (item.kind === "notice") return <NoticeRow item={item} />;
    if (item.kind === "approval") {
      const queuedCount = item.seq === pendingQueue.activeSeq ? pendingQueue.queuedCount : 0;
      const queuedAllQuestions = item.seq === pendingQueue.activeSeq ? pendingQueue.queuedAllQuestions : false;
      if (item.data.kind === "question") return <Suspense fallback={null}><QuestionCard item={item} queuedCount={queuedCount} queuedAllQuestions={queuedAllQuestions} /></Suspense>;
      if (item.data.state === "PENDING") {
        const approvalId = String(item.data.approval_id ?? "");
        return <PendingApprovalCard item={item} deciding={decidingId === approvalId} queuedCount={queuedCount} onDecide={(approved) => void decide(approvalId, approved)} />;
      }
      return null;
    }
    if (item.kind === "assistant") return <MarkdownView text={String(item.data.text ?? "")} />;
    if (item.kind === "user") return <div className="rounded-xl bg-[var(--panel-alt)] p-3 text-ui whitespace-pre-wrap">{String(item.data.text ?? "")}</div>;
    return null;
  }

  const uncertain = queueItems?.filter((message) => message.state === "uncertain") ?? [];
  const showControl = task.status === "RUNNING" && activeWorker;
  const showRecovery = task.status === "ESCALATED" || task.status === "BLOCKED";

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      <div className="border-b border-[var(--border)] bg-[var(--panel)] px-4 py-3 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-base font-semibold">{briefId}</span>
              <span className={`rounded-full px-2 py-1 font-mono text-2xs tabular-nums ${statusClass(task.status)}`}>{task.status}</span>
              <span className="rounded-full bg-[var(--panel-alt)] px-2 py-1 font-mono text-2xs tabular-nums text-[var(--muted)]">{task.stage}</span>
            </div>
            <div className="min-w-0 truncate text-ui font-medium">{task.brief.title}</div>
            <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--muted)]">
              <span className="font-mono">${task.spend.usd.toFixed(4)}</span>
              {task.branch && <span className="flex min-w-0 items-center gap-1 font-mono"><IconBranch size={12} className="shrink-0" />{task.branch}</span>}
              {bounces > 0 && <span>回环 {bounces}</span>}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {showRecovery && (
              <button type="button" onClick={() => void taskAction("retry")} className="flex h-8 items-center gap-2 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer">
                <IconRetry size={14} />
                <span>重试阶段</span>
              </button>
            )}
            {task.worktree && (
              <button type="button" disabled={handoffBusy} onClick={() => void handoff()} className="flex h-8 items-center gap-2 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer disabled:opacity-45">
                <IconModeCode size={14} />
                <span>{handoffBusy ? "接管中..." : "在会话中接管"}</span>
              </button>
            )}
            {task.status !== "DONE" && task.status !== "BLOCKED" && (
              <button type="button" onClick={() => void taskAction("skip")} className="flex h-8 items-center gap-2 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
                <IconSkip size={14} />
                <span>跳过任务</span>
              </button>
            )}
          </div>
        </div>
        <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] p-1">
          {(["stream", "brief"] as const).map((key) => (
            <button key={key} type="button" onClick={() => setTab(key)} className={`h-7 rounded-md px-3 text-xs font-medium transition-colors cursor-pointer ${tab === key ? "bg-[var(--panel)] text-[var(--text)] surface-card" : "text-[var(--muted)] hover:text-[var(--text)]"}`}>
              {key === "stream" ? "实时执行流" : "任务书与阶段历史"}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-8">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 pb-4">
          {tab === "stream" ? (
            <>
              {task.error && <div className="rounded-xl border border-[var(--err)]/30 bg-[var(--err-soft)] p-3 text-ui text-[var(--err)] whitespace-pre-wrap">{task.error}</div>}
              {blocks.map((block, index) => {
                if (block.type === "trace") {
                  return <ExecutionTraceBox key={`trace-${block.items[0]?.seq ?? index}`} items={block.items} cwd={task.worktree || undefined} threadId={streamKey} liveToolOutputByKey={state.liveToolOutputByKey} />;
                }
                const rendered = renderItem(block.item);
                return rendered ? <div key={`${block.item.seq}-${block.item.item_key ?? index}`} className="min-w-0 max-w-full">{rendered}</div> : null;
              })}
              {displayItems.length === 0 && <MascotEmpty name="scene-trace" size={64} title="暂无执行轨迹" description="任务开始后，执行动作会实时显示在这里。" className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-6" />}
              {task.status === "RUNNING" && (
                <div className="space-y-1">
                  {liveThinking?.text && <ExecutionTraceBox items={[]} cwd={task.worktree || undefined} threadId={streamKey} liveThinking={liveThinking} live />}
                  {liveDelta && <div className="min-w-0 max-w-full py-1"><MarkdownView text={liveDelta} streaming /></div>}
                  <LiveTurnStatus thread={workerThread} items={items} liveDelta={liveDelta} stats={stats} phase={livePhase} />
                </div>
              )}
            </>
          ) : (
            <div className="space-y-4">
              <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4 text-ui space-y-3">
                <div>
                  <div className="font-semibold">任务目标</div>
                  <div className="mt-1 whitespace-pre-wrap text-[var(--text-secondary)]">{task.brief.goal}</div>
                </div>
                <div>
                  <div className="font-semibold">验收标准</div>
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-[var(--text-secondary)]">
                    {task.brief.acceptance.map((line, index) => <li key={index}>{line}</li>)}
                  </ul>
                </div>
                <div>
                  <div className="font-semibold">允许修改范围</div>
                  <div className="mt-1 flex flex-wrap gap-2 font-mono text-xs">
                    {task.brief.scope.paths.map((path) => <span key={path} className="rounded-md bg-[var(--panel-alt)] px-2 py-1">{path}</span>)}
                  </div>
                </div>
                {task.brief.non_goals.length > 0 && (
                  <div>
                    <div className="font-semibold">非目标</div>
                    <ul className="mt-1 list-disc space-y-1 pl-5 text-[var(--text-secondary)]">
                      {task.brief.non_goals.map((line, index) => <li key={index}>{line}</li>)}
                    </ul>
                  </div>
                )}
                {task.brief.depends_on.length > 0 && <div className="text-xs text-[var(--muted)]">依赖：{task.brief.depends_on.join("、")}</div>}
              </section>

              <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-4">
                <div className="mb-3 text-ui font-semibold">阶段事件历史</div>
                <div className="space-y-2">
                  {detail.events.length === 0 ? <div className="text-xs text-[var(--muted)]">暂无审计事件</div> : detail.events.map((event) => (
                    <div key={event.seq} className="flex gap-3 text-xs">
                      <span className="w-32 shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">{new Date(event.ts).toLocaleString()}</span>
                      <span className="w-28 shrink-0 font-mono text-[var(--text-secondary)]">{event.type}</span>
                      <span className="min-w-0 flex-1 truncate text-[var(--muted)]">{payloadSummary(event.payload)}</span>
                    </div>
                  ))}
                </div>
              </section>
            </div>
          )}
        </div>
      </div>

      {(showControl || showRecovery) && (
        <div className="border-t border-[var(--border)] bg-[var(--panel)] px-4 py-3">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
            {controlMsg && <div className="rounded-lg bg-[var(--ok-soft)] px-3 py-2 text-xs text-[var(--ok)]">{controlMsg}</div>}
            {controlErr && <div className="rounded-lg bg-[var(--err-soft)] px-3 py-2 text-xs text-[var(--err)]">{controlErr}</div>}
            {uncertain.length > 0 && (
              <div className="rounded-lg bg-[var(--warn-soft)] p-2 space-y-2">
                {uncertain.map((message) => (
                  <div key={message.id} className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--warn)]">
                    <span className="min-w-0 flex-1 truncate">投递不确定：{message.body}</span>
                    <span className="flex gap-2">
                      <button type="button" onClick={() => void resolveUncertain(message.id, "retry")} className="h-6 rounded-md bg-[var(--panel)] px-2 font-medium transition-colors hover:bg-[var(--hover)] cursor-pointer">重试投递</button>
                      <button type="button" onClick={() => void resolveUncertain(message.id, "drop")} className="h-6 rounded-md bg-[var(--panel)] px-2 font-medium text-[var(--err)] transition-colors hover:bg-[var(--hover)] cursor-pointer">丢弃</button>
                    </span>
                  </div>
                ))}
              </div>
            )}
            {showControl && activeWorker && (
              <>
                <textarea
                  value={inputText}
                  onChange={(event) => setInputText(event.target.value)}
                  rows={2}
                  placeholder="给正在执行的 Worker 插话或排队指令..."
                  className="w-full resize-none rounded-xl border border-[var(--border-strong)] bg-[var(--panel-alt)] px-3 py-2 text-ui focus:outline-none"
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-mono text-2xs tabular-nums text-[var(--muted)]">{activeWorker.id} · {activeWorker.status}</div>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" disabled={sending || !inputText.trim()} onClick={() => void sendWorker("steer")} className="flex h-8 items-center gap-2 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer disabled:opacity-45">
                      <IconSteer size={14} />
                      <span>插话</span>
                    </button>
                    <button type="button" disabled={sending || !inputText.trim()} onClick={() => void sendWorker("queue")} className="flex h-8 items-center gap-2 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer disabled:opacity-45">
                      <IconQueue size={14} />
                      <span>排队</span>
                    </button>
                    <button type="button" onClick={() => void interruptWorker()} className="flex h-8 items-center gap-2 rounded-lg border border-[var(--err)]/30 px-3 text-xs font-medium text-[var(--err)] transition-colors hover:bg-[var(--err-soft)] cursor-pointer">
                      <IconStop size={14} />
                      <span>中断</span>
                    </button>
                    <button type="button" onClick={() => void loadQueue()} className="flex h-8 items-center gap-2 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
                      <IconQueue size={14} />
                      <span>队列</span>
                    </button>
                  </div>
                </div>
                {queueItems && (
                  <div className="max-h-32 overflow-y-auto rounded-lg bg-[var(--panel-alt)] p-2 space-y-1">
                    {queueItems.length === 0 ? <div className="text-xs text-[var(--muted)]">队列为空</div> : queueItems.map((message) => (
                      <div key={message.id} className="flex items-center justify-between gap-2 font-mono text-2xs tabular-nums text-[var(--muted)]">
                        <span className="min-w-0 flex-1 truncate">{message.body}</span>
                        <span className="shrink-0">{message.delivery}/{message.state}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
            {showRecovery && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--err-soft)] p-3">
                <span className="text-xs text-[var(--err)]">任务需要人工恢复。可直接重试、跳过，或接管隔离 Worktree 修复后返回重试。</span>
                <span className="flex gap-2">
                  <button type="button" onClick={() => void taskAction("retry")} className="flex h-7 items-center gap-1 rounded-md bg-[var(--accent)] px-2 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer"><IconRetry size={14} />重试阶段</button>
                  <button type="button" onClick={() => void taskAction("skip")} className="flex h-7 items-center gap-1 rounded-md border border-[var(--border)] px-2 text-xs font-medium transition-colors hover:bg-[var(--hover)] cursor-pointer"><IconSkip size={14} />跳过任务</button>
                  {task.worktree && <button type="button" disabled={handoffBusy} onClick={() => void handoff()} className="flex h-7 items-center gap-1 rounded-md border border-[var(--border)] px-2 text-xs font-medium transition-colors hover:bg-[var(--hover)] cursor-pointer disabled:opacity-45"><IconModeCode size={14} />在会话中接管 Worktree</button>}
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
