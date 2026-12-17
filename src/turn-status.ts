import type { EngineEvent, ThreadItemRecord, ThreadRecord } from "./types.js";

export type TurnPhase = "starting" | "thinking" | "compacting" | "generating_image" | "retrying" | "rate_limited";

export interface TurnRetryInfo {
  attempt?: number;
  max_attempts?: number;
  retry_delay_ms?: number;
  retry_at?: string;
  error_status?: number;
  reason?: string;
}

export interface TurnPhasePayload {
  thread_id: string;
  phase: TurnPhase;
  retry?: TurnRetryInfo;
}

export interface LivePhaseState {
  phase: TurnPhase;
  retry?: TurnRetryInfo;
}

export const CONSECUTIVE_ERROR_SUGGEST_THRESHOLD = 2;

const ERROR_CODE_LABELS: Record<string, string> = {
  rate_limit: "请求频率受限",
  overloaded: "服务繁忙",
  server_error: "服务端错误",
  authentication_failed: "鉴权失败",
  oauth_org_not_allowed: "组织未授权",
  account_on_hold: "账号受限",
  verification_required: "需要账号验证",
  billing_error: "计费/余额异常",
  invalid_request: "请求参数无效",
  model_not_found: "模型不可用",
  max_output_tokens: "输出长度超限",
  cloud_credential_error: "云凭据异常",
};

export function normalizeRetryReason(raw?: string, errorStatus?: number): string | undefined {
  const cleaned = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  const mapped = cleaned && ERROR_CODE_LABELS[cleaned] ? ERROR_CODE_LABELS[cleaned] : cleaned;
  const statusTag = typeof errorStatus === "number" && Number.isFinite(errorStatus) && errorStatus > 0 ? `HTTP ${errorStatus}` : "";
  const combined = statusTag && mapped && !mapped.includes(String(errorStatus))
    ? `${statusTag} · ${mapped}`
    : (mapped || statusTag);
  if (!combined) return undefined;
  return combined.length > 140 ? `${combined.slice(0, 137)}…` : combined;
}

export function buildRetryInfoFromEvent(
  event: Extract<EngineEvent, { type: "turn.retrying" }>,
  nowMs = Date.now(),
): TurnRetryInfo {
  const delayMs = typeof event.retryDelayMs === "number" && Number.isFinite(event.retryDelayMs) && event.retryDelayMs > 0
    ? Math.round(event.retryDelayMs)
    : undefined;
  const reason = normalizeRetryReason(event.message, event.errorStatus);
  return {
    ...(typeof event.attempt === "number" && event.attempt > 0 ? { attempt: event.attempt } : {}),
    ...(typeof event.maxAttempts === "number" && event.maxAttempts > 0 ? { max_attempts: event.maxAttempts } : {}),
    ...(delayMs !== undefined ? { retry_delay_ms: delayMs, retry_at: new Date(nowMs + delayMs).toISOString() } : {}),
    ...(typeof event.errorStatus === "number" && event.errorStatus > 0 ? { error_status: event.errorStatus } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function buildRateLimitInfoFromEvent(
  event: Extract<EngineEvent, { type: "rate_limited" }>,
): TurnRetryInfo {
  const reason = normalizeRetryReason(event.message);
  return {
    ...(event.resetAt ? { retry_at: event.resetAt } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function buildThreadModelKey(thread: Pick<ThreadRecord, "engine" | "provider_source" | "provider_id" | "model">): string {
  return [thread.engine, thread.provider_source ?? "native", thread.provider_id ?? "", thread.model ?? ""].join(":");
}

export function countTrailingModelErrors(items: ThreadItemRecord[], modelKey: string): number {
  let count = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item) continue;
    if (item.kind === "assistant" && item.data.completed === true) break;
    if (item.kind === "notice") {
      const kind = String(item.data.kind ?? "");
      if (kind === "configure" || kind === "handoff") break;
      if (kind === "error") {
        const prevKey = typeof item.data.model_key === "string" ? item.data.model_key : undefined;
        if (prevKey !== undefined && prevKey !== modelKey) break;
        count += 1;
      }
    }
  }
  return count;
}

export function formatCountdownSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem > 0 ? `${mins}分${rem}秒` : `${mins}分钟`;
}

export function formatLiveRetryStatus(
  state: LivePhaseState,
  nowMs: number,
): { title: string; detail?: string; countdownSec?: number } {
  const retry = state.retry;
  const retryAtMs = retry?.retry_at ? Date.parse(retry.retry_at) : Number.NaN;
  const countdownSec = Number.isFinite(retryAtMs) ? Math.max(0, Math.ceil((retryAtMs - nowMs) / 1000)) : undefined;
  if (state.phase === "rate_limited") {
    const title = countdownSec !== undefined && countdownSec > 0
      ? `模型触发限流，预计 ${formatCountdownSeconds(countdownSec)} 后恢复…`
      : "模型触发限流，正在等待配额恢复…";
    return { title, ...(retry?.reason ? { detail: retry.reason } : {}), ...(countdownSec !== undefined ? { countdownSec } : {}) };
  }
  const attemptText = retry?.attempt && retry?.max_attempts
    ? `第 ${retry.attempt}/${retry.max_attempts} 次重试`
    : retry?.attempt
      ? `第 ${retry.attempt} 次重试`
      : "重试";
  const title = countdownSec !== undefined && countdownSec > 0
    ? `模型请求出错，${formatCountdownSeconds(countdownSec)} 后进行${attemptText}…`
    : `模型请求出错，正在进行${attemptText}…`;
  return { title, ...(retry?.reason ? { detail: retry.reason } : {}), ...(countdownSec !== undefined ? { countdownSec } : {}) };
}
