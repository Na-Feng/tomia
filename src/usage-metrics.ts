import type { DiscoveredModel, EngineName, ProviderSource, ThreadRecord, ThreadUsage, Usage } from "./types.js";

export const UPSTREAM_SWITCH_COMPACT_TOKENS = 100_000;
export const HIGH_CONTEXT_RATIO = 0.75;
export const COLD_RESUME_IDLE_MS = 2 * 60 * 60 * 1000;
export const COLD_RESUME_MIN_TOKENS = 120_000;
export const LOW_CACHE_MIN_CONTEXT_TOKENS = 30_000;
export const LOW_CACHE_THRESHOLD = 0.3;
export const LOW_CACHE_STREAK_ALERT = 3;

type CacheUsage = Pick<Usage, "input_tokens" | "cached_input_tokens" | "cache_write_input_tokens">;

export function computeCacheHitRate(usage: CacheUsage): number | undefined {
  if ((usage.cached_input_tokens === undefined && usage.cache_write_input_tokens === undefined) || usage.input_tokens <= 0) return undefined;
  return Math.min(1, Math.max(0, (usage.cached_input_tokens ?? 0) / usage.input_tokens));
}

export function resolveUpstreamKey(input: { engine: EngineName; providerSource?: ProviderSource; providerId?: string; model?: string; discoveredModel?: DiscoveredModel }): string {
  const source = input.providerSource ?? "native";
  if (source === "native") return `native:${input.engine}`;
  if (source === "custom") return `custom:${input.providerId ?? "default"}`;
  const model = input.model?.trim() ?? "";
  if (input.discoveredModel?.is_routing_group || model.startsWith("group/")) return `magpie:group:${model || input.providerId || "unknown"}`;
  const key = input.discoveredModel?.provider_id ?? (model.includes("/") ? model.split("/")[0] : undefined) ?? input.providerId ?? "magpie";
  return `magpie:${key}`;
}

export function nextLowCacheStreak(params: { prevStreak?: number; contextTokens?: number; hitRate?: number; skipColdTurn?: boolean }): number {
  if (params.skipColdTurn) return 0;
  if (params.hitRate === undefined) return params.prevStreak ?? 0;
  if (params.hitRate >= LOW_CACHE_THRESHOLD) return 0;
  if ((params.contextTokens ?? 0) < LOW_CACHE_MIN_CONTEXT_TOKENS) return params.prevStreak ?? 0;
  return (params.prevStreak ?? 0) + 1;
}

export function shouldWarnHighContext(usage?: Pick<ThreadUsage, "context_tokens" | "context_window">): boolean {
  return usage?.context_tokens !== undefined && usage.context_window !== undefined && usage.context_window > 0 && usage.context_tokens / usage.context_window >= HIGH_CONTEXT_RATIO;
}

export function shouldSuggestColdResumeCompact(thread: Pick<ThreadRecord, "engine_session_ref" | "usage" | "updated_at">, nowMs = Date.now()): boolean {
  const tokens = thread.usage?.context_tokens ?? 0;
  const stamp = Date.parse(thread.usage?.updated_at || thread.updated_at);
  return Boolean(thread.engine_session_ref) && tokens >= COLD_RESUME_MIN_TOKENS && Number.isFinite(stamp) && nowMs - stamp >= COLD_RESUME_IDLE_MS;
}

export function shouldAlertLowCache(usage?: Pick<ThreadUsage, "low_cache_streak">): boolean {
  return (usage?.low_cache_streak ?? 0) >= LOW_CACHE_STREAK_ALERT;
}
