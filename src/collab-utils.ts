import type { Database } from "./db.js";
import type { EngineAdapter, SessionHandle, ThreadRecord } from "./types.js";
import type { AssistantTurnMetrics, CollabRunRecord, CollabSummary, WorkerRecord } from "./types.js";

export interface ActiveRun {
  run: CollabRunRecord;
  cancelled: boolean;
  shutdown: boolean;
  runningTurns: number;
  turnSeq: number;
  currentWorkerId?: string;
  currentHandle?: SessionHandle;
  currentAdapter?: EngineAdapter;
  driver?: Promise<void>;
}

export interface RoleSession {
  handle: SessionHandle;
  resumed: boolean;
  adapter: EngineAdapter;
  worker: WorkerRecord;
  engineRef?: string;
  initialRoSnapshot?: string;
}

export interface RoleTurnInput {
  text: string | ((resumed: boolean) => string);
  images?: import("./types.js").ResolvedImageAttachment[];
  outputSchema?: unknown;
  systemPrompt?: string;
}

export interface RoleTurnResult {
  text: string;
  structured?: unknown;
  metrics: AssistantTurnMetrics;
}

export interface StructuredRoleTurn<T> {
  value: T;
  metrics: AssistantTurnMetrics;
}

export function emptyRoleUsage(): CollabRunRecord["role_usage"] {
  return {
    analyst: { turns: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, duration_ms: 0 },
    executor: { turns: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, duration_ms: 0 },
    reviewer: { turns: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, duration_ms: 0 },
    deliverer: { turns: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, duration_ms: 0 },
  };
}

export function buildCollabSummary(run: CollabRunRecord): CollabSummary {
  const total = run.tasks.length;
  const index = total === 0 ? 0 : Math.min(run.current_task_index + 1, total);
  return {
    run_id: run.id,
    phase: run.phase,
    task_index: index,
    task_total: total,
    delivery_round: run.delivery_round,
    max_delivery_rounds: run.config_snapshot.max_delivery_rounds,
    ...(run.active_role ? { active_role: run.active_role } : {}),
    ...(run.recoverable ? { recoverable: true } : {}),
  };
}

export function previewJson(value: unknown): string {
  if (value === undefined) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

export function isTerminal(phase: CollabRunRecord["phase"]): boolean {
  return ["COMPLETED", "FAILED_DELIVERY", "ERROR", "CANCELLED"].includes(phase);
}

export function markThreadWaiting(db: Database, thread: ThreadRecord, requestId: string, runId: string): void {
  thread.status = "WAITING_INPUT";
  thread.updated_at = new Date().toISOString();
  db.put("thread", thread.id, thread);
  db.append("thread.waiting", { thread_id: thread.id, request_id: requestId, collab_run_id: runId });
}

export function markThreadResumed(db: Database, thread: ThreadRecord, requestId: string, runId: string): void {
  if (thread.status !== "WAITING_INPUT") return;
  thread.status = "RUNNING";
  thread.updated_at = new Date().toISOString();
  db.put("thread", thread.id, thread);
  db.append("thread.resumed", { thread_id: thread.id, request_id: requestId, collab_run_id: runId });
}
