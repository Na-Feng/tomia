import type { ThreadInteractionMode, ThreadUsage } from "../types.js";

export function resolveComposerPlaceholder(options: {
  hasSuggestion: boolean;
  interactionMode: ThreadInteractionMode;
  isRunning: boolean;
  isStandalone: boolean;
}): string {
  if (options.hasSuggestion) return "";
  if (options.interactionMode === "collab") {
    return options.isRunning ? "Ensemble 运行中，可点击右侧停止按钮或按 Esc 中断…" : "输入需求，Ensemble 四角色将按方案→逐任务执行审查→终审运行…";
  }
  if (options.isRunning) return "输入补充指令插话纠偏…";
  if (options.isStandalone) return "直接开始对话，可粘贴长文本/代码或图片…";
  if (options.interactionMode === "plan") return "描述需求以分析代码并生成方案（只读不改文件）…";
  if (options.interactionMode === "fusion") return "输入开发需求，主控 Lead 负责规划审查，副手 Sidekick 持久上下文执行…";
  return "描述开发任务，输入 @ 引用文件或粘贴图片…";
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
