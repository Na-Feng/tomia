import { randomUUID } from "node:crypto";
import type { Database } from "./db.js";
import { extractToolCompleteMeta, extractToolStartMeta } from "./tool-meta.js";
import { roundOf, taskStreamKey } from "./task-utils.js";
import { buildRateLimitInfoFromEvent, buildRetryInfoFromEvent, normalizeRetryReason, type TurnPhasePayload } from "./turn-status.js";
import type { ApprovalRecord, EngineEvent, GateReport, ReviewVerdict, StageSpec, TaskRecord, ThreadItemKind, ThreadItemRecord, WorkerRecord } from "./types.js";

export interface PipelineStreamCallbacks {
  onDelta?: (payload: { thread_id: string; delta: string }) => void;
  onThinkingDelta?: (payload: { thread_id: string; delta: string; started_at: number }) => void;
  onToolOutput?: (payload: { thread_id: string; item_key: string; delta: string }) => void;
  onPhase?: (payload: TurnPhasePayload) => void;
}

interface TurnState {
  streamKey: string;
  runId: string;
  taskId: string;
  workerId: string;
  cwd: string;
  stage: string;
  role: string;
  round: number;
  turnKey: string;
  segmentText: string;
  segmentIndex: number;
  flushedSegments: string[];
  lastAssistantKey?: string;
  lastAssistantText?: string;
  openTools: Map<string, string[]>;
  openToolsById: Map<string, { name: string; key: string }>;
  toolCounter: number;
  toolStartTimes: Map<string, number>;
  thinkingIndex: number;
  thinkingText: string;
  thinkingStartedAt?: number;
  toolOutputBuffers: Map<string, string>;
}

export class PipelineEventRecorder {
  private readonly turns = new Map<string, TurnState>();
  private readonly unsubscribe: () => void;

  constructor(private readonly db: Database, private readonly callbacks: PipelineStreamCallbacks) {
    this.unsubscribe = db.onEvent((event) => {
      if (event.type !== "approval.pending" && event.type !== "approval.decided") return;
      if (!event.task_id || !event.run_id || event.run_id === "interactive") return;
      const approvalId = String(event.payload.approval_id ?? "");
      const approval = this.db.get<ApprovalRecord>("approval", approvalId);
      if (!approval) return;
      const streamKey = taskStreamKey(event.run_id, event.task_id);
      this.db.upsertThreadItemWithEvent(streamKey, `approval:${approval.id}`, "approval", {
        approval_id: approval.id, kind: approval.kind, request: approval.request,
        state: approval.state, decided_by: approval.decided_by, decision: approval.decision,
      }, { run_id: event.run_id, task_id: event.task_id, worker_id: approval.worker_id });
    });
  }

  dispose(): void {
    this.unsubscribe();
  }

  onStageStart(task: TaskRecord, stage: StageSpec, worker: WorkerRecord): void {
    const state = this.newTurn(task, stage, worker);
    this.turns.set(worker.id, state);
    this.append(state, "notice", {
      kind: "stage_started", stage: stage.id, role: worker.role, engine: worker.engine,
      ...(worker.model ? { model: worker.model } : {}), round: roundOf(task),
      message: `开始阶段 ${stage.id}（${worker.role} · ${worker.engine}${worker.model ? ` / ${worker.model}` : ""} · 第 ${roundOf(task)} 轮）`,
    });
    this.callbacks.onPhase?.({ thread_id: state.streamKey, phase: "starting" });
  }

  onEngineEvent(worker: WorkerRecord, event: EngineEvent): void {
    const state = this.turns.get(worker.id) ?? this.recoverTurn(worker);
    if (!state) return;
    if (event.type === "session.opened" || event.type === "turn.started") {
      this.callbacks.onPhase?.({ thread_id: state.streamKey, phase: "thinking" });
      return;
    }
    if (event.type === "turn.status") {
      this.callbacks.onPhase?.({ thread_id: state.streamKey, phase: event.phase });
      return;
    }
    if (event.type === "turn.retrying") {
      this.callbacks.onPhase?.({ thread_id: state.streamKey, phase: "retrying", retry: buildRetryInfoFromEvent(event) });
      return;
    }
    if (event.type === "rate_limited") {
      this.callbacks.onPhase?.({ thread_id: state.streamKey, phase: "rate_limited", retry: buildRateLimitInfoFromEvent(event) });
      return;
    }
    if (event.type === "reasoning.delta") {
      state.thinkingStartedAt ??= Date.now();
      state.thinkingText += event.text;
      this.callbacks.onThinkingDelta?.({ thread_id: state.streamKey, delta: event.text, started_at: state.thinkingStartedAt });
      return;
    }
    if (event.type === "reasoning.completed") {
      this.flushThinking(state, event.text, event.durationMs);
      return;
    }
    if (event.type === "tool.output") {
      const key = this.outputKey(state, event);
      if (key) {
        const buffered = (state.toolOutputBuffers.get(key) ?? "") + event.delta;
        state.toolOutputBuffers.set(key, buffered.slice(-16000));
        this.callbacks.onToolOutput?.({ thread_id: state.streamKey, item_key: key, delta: event.delta });
      }
      return;
    }
    if (event.type === "message.delta") {
      this.flushThinking(state);
      state.segmentText += event.text;
      this.callbacks.onDelta?.({ thread_id: state.streamKey, delta: event.text });
      return;
    }
    if (event.type === "tool.started") {
      this.flushThinking(state);
      this.flushAssistant(state);
      const key = event.toolCallId ? `tool:${state.turnKey}:${event.toolCallId}` : `tool:${state.turnKey}:${++state.toolCounter}`;
      state.toolStartTimes.set(key, Date.now());
      if (event.toolCallId) state.openToolsById.set(event.toolCallId, { name: event.name, key });
      const list = state.openTools.get(event.name) ?? [];
      list.push(key);
      state.openTools.set(event.name, list);
      this.upsert(state, key, "tool", {
        name: event.name, status: "running", started_at: new Date().toISOString(),
        ...extractToolStartMeta(event.name, event.input, state.cwd), input_preview: previewJson(event.input),
      });
      return;
    }
    if (event.type === "tool.completed") {
      this.completeTool(state, event);
      return;
    }
    if (event.type === "message.completed") {
      this.flushThinking(state);
      const extra = {
        ...(event.structured !== undefined ? { structured: event.structured } : {}),
        stage: state.stage, role: state.role, round: state.round,
      };
      if (state.segmentText.trim()) {
        state.segmentText = state.flushedSegments.length === 0 && event.text && event.text.length >= state.segmentText.length ? event.text : state.segmentText;
        this.flushAssistant(state, extra);
      } else if (event.text.trim()) {
        const finalText = event.text.trim();
        const duplicate = state.flushedSegments.length > 0 && (
          finalText === state.lastAssistantText?.trim() ||
          finalText === state.flushedSegments.join("").trim() ||
          finalText === state.flushedSegments.join("\n\n").trim()
        );
        if (!duplicate) {
          state.segmentText = event.text;
          this.flushAssistant(state, extra);
        }
      }
      return;
    }
    if (event.type === "turn.completed") {
      this.flushThinking(state);
      this.closeTools(state, event.outcome === "interrupted" ? "interrupted" : "done");
      this.flushAssistant(state);
      this.completeLastAssistant(state);
      this.turns.delete(worker.id);
      return;
    }
    if (event.type === "turn.failed") {
      this.flushThinking(state);
      this.closeTools(state, "interrupted");
      this.flushAssistant(state);
      this.append(state, "notice", { kind: "error", message: `${event.kind}: ${event.message}` });
      this.turns.delete(worker.id);
    }
  }

  onQuotaWait(worker: WorkerRecord, resetAt?: string, reason?: string): void {
    if (!worker.task_id) return;
    const cleaned = normalizeRetryReason(reason);
    this.callbacks.onPhase?.({
      thread_id: taskStreamKey(worker.run_id, worker.task_id),
      phase: "rate_limited",
      retry: { ...(resetAt ? { retry_at: resetAt } : {}), ...(cleaned ? { reason: cleaned } : {}) },
    });
  }

  onGateResult(task: TaskRecord, stage: StageSpec, report: GateReport, gateUri: string, diffUri?: string): void {
    const failed = report.checks.filter((check) => !check.passed).map((check) => check.id);
    const message = report.passed ? `门禁通过（测试数 ${report.test_count}）` : `门禁未通过：${failed.join("、")}`;
    this.appendTaskNotice(task, stage, undefined, {
      kind: "gate_result", stage: stage.id, round: roundOf(task), passed: report.passed, test_count: report.test_count,
      gate_uri: gateUri, ...(diffUri ? { diff_uri: diffUri } : {}), failed_checks: failed, message,
    });
  }

  onReviewVerdict(task: TaskRecord, stage: StageSpec, verdict: ReviewVerdict): void {
    const blocking = verdict.findings.filter((finding) => (stage.block_on ?? ["blocker", "major"]).includes(finding.severity)).length;
    const message = `审查结论 ${verdict.verdict}：${verdict.summary}`;
    this.appendTaskNotice(task, stage, undefined, {
      kind: "review_verdict", stage: stage.id, round: roundOf(task), verdict: verdict.verdict, summary: verdict.summary,
      findings_count: verdict.findings.length, blocking_count: blocking, message,
    });
  }

  onIntegrationResult(task: TaskRecord, stage: StageSpec, status: string, output?: string, commit?: string): void {
    const message = status === "merged" ? `集成完成${commit ? `：${commit.slice(0, 12)}` : ""}` : `集成${status === "conflict" ? "冲突" : "失败"}`;
    this.appendTaskNotice(task, stage, undefined, {
      kind: "integration_result", stage: stage.id, round: roundOf(task), status,
      ...(commit ? { commit } : {}), ...(output ? { output: output.slice(0, 1000) } : {}), message,
    });
  }

  private newTurn(task: TaskRecord, stage: StageSpec, worker: WorkerRecord): TurnState {
    return {
      streamKey: taskStreamKey(task.run_id, task.id), runId: task.run_id, taskId: task.id, workerId: worker.id,
      cwd: worker.worktree, stage: stage.id, role: worker.role, round: roundOf(task), turnKey: randomUUID(),
      segmentText: "", segmentIndex: 0, flushedSegments: [],
      openTools: new Map(), openToolsById: new Map(), toolCounter: 0, toolStartTimes: new Map(),
      thinkingIndex: 0, thinkingText: "", toolOutputBuffers: new Map(),
    };
  }

  private recoverTurn(worker: WorkerRecord): TurnState | undefined {
    if (!worker.task_id || worker.run_id === "interactive") return undefined;
    const task = this.db.get<TaskRecord>("task", worker.task_id);
    if (!task) return undefined;
    const stage = { id: task.stage } as StageSpec;
    const state = this.newTurn(task, stage, worker);
    this.turns.set(worker.id, state);
    return state;
  }

  private outputKey(state: TurnState, event: Extract<EngineEvent, { type: "tool.output" }>): string | undefined {
    if (event.toolCallId) {
      const key = state.openToolsById.get(event.toolCallId)?.key;
      if (key) return key;
    }
    if (event.name) {
      const key = state.openTools.get(event.name)?.at(-1);
      if (key) return key;
    }
    return [...state.openTools.values()].at(-1)?.at(-1);
  }

  private completeTool(state: TurnState, event: Extract<EngineEvent, { type: "tool.completed" }>): void {
    let key: string | undefined;
    if (event.toolCallId) {
      const tracked = state.openToolsById.get(event.toolCallId);
      if (tracked) {
        key = tracked.key;
        state.openToolsById.delete(event.toolCallId);
        removeOpenToolKey(state, tracked.name, tracked.key);
      }
    }
    if (!key) {
      const list = state.openTools.get(event.name);
      key = list?.shift();
      if (list?.length === 0) state.openTools.delete(event.name);
    }
    key ??= `tool:${state.turnKey}:${++state.toolCounter}`;
    const existing = this.db.listThreadItems(state.streamKey).find((item) => item.item_key === key);
    const name = event.name === "tool" && typeof existing?.data.name === "string" ? existing.data.name : event.name;
    const started = state.toolStartTimes.get(key);
    state.toolStartTimes.delete(key);
    const durationMs = started === undefined ? undefined : Date.now() - started;
    const meta = extractToolCompleteMeta(name, event.output, existing?.data ?? {}, state.cwd, durationMs);
    if (!meta.output_text) {
      const buffered = state.toolOutputBuffers.get(key);
      if (buffered) meta.output_text = buffered.slice(-4000);
    }
    state.toolOutputBuffers.delete(key);
    this.upsert(state, key, "tool", {
      ...(existing?.data ?? { name, summary: name }), ...meta,
      name, status: "done", output_preview: previewJson(event.output),
    });
  }

  private closeTools(state: TurnState, status: "done" | "interrupted"): void {
    const keys = new Set<string>();
    for (const list of state.openTools.values()) for (const key of list) keys.add(key);
    const items = this.db.listThreadItems(state.streamKey);
    for (const key of keys) {
      const existing = items.find((item) => item.item_key === key);
      const name = typeof existing?.data.name === "string" ? existing.data.name : "tool";
      const started = state.toolStartTimes.get(key);
      this.upsert(state, key, "tool", {
        ...(existing?.data ?? { name, summary: name }),
        ...(started === undefined ? {} : { duration_ms: Math.max(0, Date.now() - started) }),
        name, status,
      });
    }
    state.openTools.clear();
    state.openToolsById.clear();
    state.toolStartTimes.clear();
    state.toolOutputBuffers.clear();
  }

  private flushThinking(state: TurnState, overrideText?: string, overrideDurationMs?: number): void {
    const text = state.thinkingText.trim() ? state.thinkingText : (overrideText ?? "");
    if (!text.trim()) return;
    const durationMs = overrideDurationMs ?? (state.thinkingStartedAt ? Math.max(0, Date.now() - state.thinkingStartedAt) : 0);
    this.upsert(state, `${state.turnKey}:think:${state.thinkingIndex++}`, "thinking", { text, duration_ms: Math.round(durationMs), completed: true });
    state.thinkingText = "";
    state.thinkingStartedAt = undefined;
  }

  private flushAssistant(state: TurnState, extra: Record<string, unknown> = {}): void {
    if (!state.segmentText.trim()) return;
    const text = state.segmentText;
    const key = `${state.turnKey}:seg:${state.segmentIndex++}`;
    this.upsert(state, key, "assistant", {
      text, completed: false, segment: true,
      stage: state.stage, role: state.role, round: state.round, ...extra,
    });
    state.flushedSegments.push(text);
    state.lastAssistantKey = key;
    state.lastAssistantText = text;
    state.segmentText = "";
  }

  private completeLastAssistant(state: TurnState): void {
    if (!state.lastAssistantKey) return;
    const existing = this.db.listThreadItems(state.streamKey).find((item) => item.item_key === state.lastAssistantKey);
    if (!existing) return;
    this.upsert(state, state.lastAssistantKey, "assistant", { ...existing.data, completed: true });
  }

  private appendTaskNotice(task: TaskRecord, stage: StageSpec, workerId: string | undefined, data: Record<string, unknown>): ThreadItemRecord {
    const state = [...this.turns.values()].find((turn) => turn.taskId === task.id);
    const streamKey = taskStreamKey(task.run_id, task.id);
    const worker = workerId ?? state?.workerId;
    return this.db.appendThreadItemWithEvent(streamKey, "notice", { stage: stage.id, ...data }, {
      run_id: task.run_id, task_id: task.id, ...(worker ? { worker_id: worker } : {}),
    });
  }

  private append(state: TurnState, kind: ThreadItemKind, data: Record<string, unknown>): ThreadItemRecord {
    return this.db.appendThreadItemWithEvent(state.streamKey, kind, data, { run_id: state.runId, task_id: state.taskId, worker_id: state.workerId });
  }

  private upsert(state: TurnState, key: string, kind: ThreadItemKind, data: Record<string, unknown>): ThreadItemRecord {
    return this.db.upsertThreadItemWithEvent(state.streamKey, key, kind, data, { run_id: state.runId, task_id: state.taskId, worker_id: state.workerId });
  }
}

function removeOpenToolKey(state: TurnState, name: string, key: string): void {
  const list = state.openTools.get(name)?.filter((item) => item !== key);
  if (list?.length) state.openTools.set(name, list);
  else state.openTools.delete(name);
}

function previewJson(value: unknown): string {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 1200 ? `${text.slice(0, 1200)}…` : text;
}
