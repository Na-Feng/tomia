import type { ThreadInteractionMode, ThreadUsage } from "../types.js";

export function resolveComposerPlaceholder(options: {
  hasSuggestion: boolean;
  interactionMode: ThreadInteractionMode;
  isRunning: boolean;
  isStandalone: boolean;
}): string {
  if (options.hasSuggestion) return "";
  if (options.interactionMode === "collab") {
    return options.isRunning ? "运行中，按 Esc 停止…" : "描述开发需求…";
  }
  if (options.isRunning) return "输入补充指令…";
  if (options.isStandalone) return "问点什么…";
  if (options.interactionMode === "fusion") return "描述开发需求…";
  return "描述任务，@ 引用文件…";
}

export function formatCacheUsageSummary(usage: ThreadUsage, formatTokens: (value: number) => string): string | undefined {
  if (usage.cached_input_tokens !== undefined && usage.input_tokens > 0) {
    const hitRate = Math.min(1, Math.max(0, usage.cached_input_tokens / usage.input_tokens));
    const uncached = Math.max(0, usage.input_tokens - usage.cached_input_tokens - (usage.cache_write_input_tokens ?? 0));
    return `缓存命中 ${Math.round(hitRate * 100)}%（复用 ${formatTokens(usage.cached_input_tokens)} / 新输入 ${formatTokens(uncached)}）`;
  }
  if (usage.last_cache_hit_rate !== undefined) return `最近缓存命中 ${Math.round(usage.last_cache_hit_rate * 100)}%`;
  return undefined;
}
