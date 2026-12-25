import type { Database } from "./db.js";
import type { CollabRoleId, EngineAdapter, NormalizedQuestionDetail, QuestionFieldAnswer, SessionHandle, ThreadRecord } from "./types.js";
import type { AssistantTurnMetrics, CollabRunRecord, CollabSummary, WorkerRecord } from "./types.js";

export const DEFAULT_COLLAB_TURN_INACTIVITY_MS = 10 * 60 * 1000;
export const DEFAULT_COLLAB_MAX_TRANSIENT_RETRIES = 3;
export const DEFAULT_COLLAB_RETRY_BASE_MS = 5_000;
export const DEFAULT_COLLAB_RETRY_MAX_MS = 5 * 60 * 1000;

export class CollabTransientError extends Error {
  readonly retryable = true;
  constructor(
    readonly kind: "watchdog_timeout" | "session_closed" | "rate_limit" | "transient_failure",
    message: string,
    readonly resetAt?: string,
  ) {
    super(message);
    this.name = "CollabTransientError";
  }
}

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

const NON_RETRYABLE_ERROR_RE = /\b(authentication_failed|invalid_request|model_not_found|billing_error|oauth_org_not_allowed|account_on_hold|verification_required|permission denied|unauthorized|forbidden)\b|鉴权失败|余额|违规修改|Schema 校验/i;
const TRANSIENT_ERROR_RE = /\b(429|500|502|503|504|rate[_ -]?limit|overloaded|server_error|timeout|timed out|etimedout|econnreset|econnrefused|epipe|socket hang up|network|fetch failed|process_exit|temporarily unavailable|service unavailable|bad gateway|gateway timeout)\b|限流|服务繁忙|超时|连接中断/i;

export function isTransientFailureMessage(message: string, kind?: string): boolean {
  if (NON_RETRYABLE_ERROR_RE.test(message)) return false;
  if (kind === "process_exit" || kind === "rate_limit" || kind === "timeout") return true;
  return TRANSIENT_ERROR_RE.test(message);
}

export function isRetryableCollabError(error: unknown): error is CollabTransientError {
  return error instanceof CollabTransientError;
}

export function computeCollabRetryDelayMs(
  attempt: number,
  resetAt?: string,
  baseMs = DEFAULT_COLLAB_RETRY_BASE_MS,
  maxMs = DEFAULT_COLLAB_RETRY_MAX_MS,
  nowMs = Date.now(),
): number {
  const safeBase = Math.max(10, baseMs);
  const safeMax = Math.max(safeBase, maxMs);
  if (resetAt) {
    const target = Date.parse(resetAt);
    if (Number.isFinite(target) && target > nowMs) {
      return Math.min(safeMax, Math.max(safeBase, target - nowMs));
    }
  }
  const exp = safeBase * Math.pow(2, Math.max(0, attempt - 1));
  return Math.min(safeMax, Math.round(exp));
}

export async function sleepCancellable(ms: number, isCancelled: () => boolean): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, ms);
  while (Date.now() < deadline) {
    if (isCancelled()) return false;
    const step = Math.min(200, Math.max(1, deadline - Date.now()));
    await new Promise<void>((resolve) => setTimeout(resolve, step));
  }
  return !isCancelled();
}

const UNATTENDED_DEFAULT_TEXT = "按仓库现有约定选择工程最优默认项继续执行，并将关键决策记录到假设或执行摘要中。";

export function buildUnattendedQuestionDecision(detail: unknown): { approved: true; value: unknown; summary: string } {
  const record = detail && typeof detail === "object" ? detail as Partial<NormalizedQuestionDetail> : undefined;
  const questions = Array.isArray(record?.questions) ? record.questions : [];
  if (questions.length === 0) {
    return { approved: true, value: UNATTENDED_DEFAULT_TEXT, summary: UNATTENDED_DEFAULT_TEXT };
  }
  const answers: Record<string, QuestionFieldAnswer> = {};
  const parts: string[] = [];
  for (const field of questions) {
    if (!field || typeof field.id !== "string") continue;
    if (field.kind === "boolean") {
      const val = typeof field.defaultValue === "boolean" ? field.defaultValue : true;
      answers[field.id] = { value: val };
      parts.push(`${field.header ?? field.id}=${String(val)}`);
    } else if (field.kind === "number") {
      const val = typeof field.defaultValue === "number" && Number.isFinite(field.defaultValue) ? field.defaultValue : 0;
      answers[field.id] = { value: val };
      parts.push(`${field.header ?? field.id}=${String(val)}`);
    } else if (field.kind === "choice" && Array.isArray(field.options) && field.options.length > 0) {
      const byDefault = typeof field.defaultValue === "string"
        ? field.options.find((opt) => opt.label === field.defaultValue)
        : undefined;
      const byRecommended = field.options.find((opt) => /推荐|recommended/i.test(`${opt.label} ${opt.description ?? ""}`));
      const picked = byDefault ?? byRecommended ?? field.options[0]!;
      answers[field.id] = { selected: [picked.label] };
      parts.push(`${field.header ?? field.id}=${picked.label}`);
    } else {
      const text = typeof field.defaultValue === "string" && field.defaultValue.trim()
        ? field.defaultValue.trim()
        : UNATTENDED_DEFAULT_TEXT;
      answers[field.id] = { text };
      parts.push(`${field.header ?? field.id}=默认约定`);
    }
  }
  const summary = parts.length > 0 ? `无人值守自动选择：${parts.join("；")}` : UNATTENDED_DEFAULT_TEXT;
  return { approved: true, value: { status: "answered", answers, summary }, summary };
}

const VERIFICATION_ARTIFACT_DIR_RE = /^(?:dist|build|out|coverage|target|test-results|playwright-report|\.next|\.nuxt|\.svelte-kit|\.turbo|\.cache|\.vite|\.parcel-cache|\.nyc_output|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)(?:\/|$)/i;
const VERIFICATION_ARTIFACT_SEG_RE = /(?:^|\/)(?:dist|build|coverage|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.turbo|\.cache|\.vite|\.next|\.nuxt|\.nyc_output|test-results|playwright-report)\//i;
const VERIFICATION_ARTIFACT_FILE_RE = /(?:^|\/)(?:\.eslintcache|\.stylelintcache|[^/]+\.tsbuildinfo|[^/]+\.pyc|[^/]+\.pyo)$/i;

export function isVerificationArtifactPath(rawPath: string): boolean {
  const path = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!path) return false;
  return VERIFICATION_ARTIFACT_DIR_RE.test(path)
    || VERIFICATION_ARTIFACT_SEG_RE.test(path)
    || VERIFICATION_ARTIFACT_FILE_RE.test(path);
}

export function filterReadOnlyViolations(
  role: CollabRoleId,
  files: Array<{ path: string; status?: string }>,
): { violations: string[]; artifacts: string[] } {
  const violations: string[] = [];
  const artifacts: string[] = [];
  for (const file of files) {
    if (role === "deliverer" && isVerificationArtifactPath(file.path)) artifacts.push(file.path);
    else violations.push(file.path);
  }
  return { violations, artifacts };
}

export interface TurnWatchdog {
  promise: Promise<never>;
  arm: () => void;
  pause: () => void;
  resume: () => void;
  clear: () => void;
}

export function createTurnWatchdog(timeoutMs: number, label: string, onTimeout: () => void): TurnWatchdog {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let paused = false;
  let rejectFn: ((err: Error) => void) | undefined;
  const clear = () => { if (timer) { clearTimeout(timer); timer = undefined; } };
  const arm = () => {
    clear();
    if (paused || timeoutMs <= 0) return;
    timer = setTimeout(() => {
      onTimeout();
      rejectFn?.(new CollabTransientError("watchdog_timeout", `${label}回合超过 ${Math.round(timeoutMs / 1000)}s 无响应，已触发看门狗中止`));
    }, timeoutMs);
    timer.unref?.();
  };
  const promise = new Promise<never>((_resolve, reject) => { rejectFn = reject; });
  return {
    promise,
    arm,
    pause: () => { paused = true; clear(); },
    resume: () => { paused = false; arm(); },
    clear,
  };
}

export async function runCollabWithTransientRetry<T>(options: {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  isCancelled: () => boolean;
  onCancel: () => Error;
  onRetry: (info: { attempt: number; maxRetries: number; delayMs: number; error: CollabTransientError }) => void;
  run: (attempt: number) => Promise<T>;
}): Promise<T> {
  const maxRetries = Math.max(0, options.maxRetries);
  for (let attempt = 1; ; attempt++) {
    if (options.isCancelled()) throw options.onCancel();
    try {
      return await options.run(attempt);
    } catch (error) {
      if (options.isCancelled()) throw options.onCancel();
      if (!isRetryableCollabError(error) || attempt > maxRetries) throw error;
      const delayMs = computeCollabRetryDelayMs(attempt, error.resetAt, options.baseDelayMs, options.maxDelayMs);
      options.onRetry({ attempt, maxRetries, delayMs, error });
      const ok = await sleepCancellable(delayMs, options.isCancelled);
      if (!ok) throw options.onCancel();
    }
  }
}
