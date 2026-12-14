import type { DiscoverySnapshot, EngineName, ProviderSource } from "../types.js";

export const DEFAULT_ENGINE_EFFORT_LEVELS: Partial<Record<EngineName, string[]>> = {
  codex: ["low", "medium", "high"],
  "claude-code": ["low", "medium", "high"],
  pi: ["low", "medium", "high"],
  antigravity: ["low", "medium", "high", "xhigh"],
};

const EFFORT_LABELS: Record<string, string> = {
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "超高",
};

export interface EffortTone {
  tier: "auto" | "low" | "medium" | "high" | "xhigh";
  color: string;
  accent: string;
  soft: string;
  border: string;
  track: string;
}

export function formatEffortLabel(effort?: string): string {
  if (!effort) return "自动";
  return EFFORT_LABELS[effort] ?? effort;
}

export function effortHint(effort?: string): string {
  if (!effort) return "按需自适应调节深度";
  switch (effort) {
    case "minimal":
    case "low":
      return "快速响应，轻量思考";
    case "medium":
      return "均衡速度与推理深度";
    case "high":
      return "深度多步推演，耗时更高";
    case "xhigh":
    case "max":
      return "极限算力推演，消耗最高";
    default:
      return "自定义推理强度";
  }
}

export function effortTooltip(effort?: string): string {
  if (!effort) return "自动：由模型自行决定思考深度";
  switch (effort) {
    case "minimal":
    case "low":
      return "低：快速回答，思考深度最浅";
    case "medium":
      return "中：平衡速度与推理深度";
    case "high":
      return "高：更深入的推理，耗时与 Token 消耗更高";
    case "xhigh":
    case "max":
      return "超高：极限深度思考，耗时与 Token 消耗最高";
    default:
      return `${formatEffortLabel(effort)}：自定义推理强度`;
  }
}

export function effortTone(effort?: string): EffortTone {
  if (!effort) {
    return {
      tier: "auto",
      color: "var(--muted)",
      accent: "var(--border-strong)",
      soft: "var(--panel-alt)",
      border: "var(--border)",
      track: "color-mix(in srgb, var(--brand-step-1) 60%, var(--panel-alt))",
    };
  }
  if (effort === "minimal" || effort === "low") {
    return {
      tier: "low",
      color: "color-mix(in srgb, var(--brand) 52%, var(--muted))",
      accent: "var(--brand-step-1)",
      soft: "color-mix(in srgb, var(--brand-step-2) 8%, transparent)",
      border: "color-mix(in srgb, var(--brand-step-2) 24%, var(--border))",
      track: "var(--brand-step-1)",
    };
  }
  if (effort === "medium") {
    return {
      tier: "medium",
      color: "color-mix(in srgb, var(--brand) 78%, var(--text-secondary))",
      accent: "var(--brand-step-2)",
      soft: "color-mix(in srgb, var(--brand-step-2) 11%, transparent)",
      border: "color-mix(in srgb, var(--brand-step-2) 32%, var(--border))",
      track: "linear-gradient(90deg, var(--brand-step-1) 0%, var(--brand-step-2) 100%)",
    };
  }
  if (effort === "high") {
    return {
      tier: "high",
      color: "var(--brand)",
      accent: "var(--brand)",
      soft: "color-mix(in srgb, var(--brand) 10%, transparent)",
      border: "color-mix(in srgb, var(--brand) 36%, var(--border))",
      track: "linear-gradient(90deg, var(--brand-step-1) 0%, var(--brand-step-2) 48%, var(--brand) 100%)",
    };
  }
  return {
    tier: "xhigh",
    color: "var(--brand-step-4)",
    accent: "var(--brand-step-4)",
    soft: "color-mix(in srgb, var(--brand-step-4) 13%, transparent)",
    border: "color-mix(in srgb, var(--brand-step-4) 44%, var(--border))",
    track: "linear-gradient(90deg, var(--brand-step-1) 0%, var(--brand-step-2) 38%, var(--brand) 72%, var(--brand-step-4) 100%)",
  };
}

function fluidStopColor(stop?: string): string {
  if (!stop) return "color-mix(in srgb, var(--brand-step-1) 70%, var(--panel-alt))";
  return effortTone(stop).accent;
}

export function buildFluidSpectrumGradient(options: string[]): string {
  const stops = buildEffortStops(options);
  if (stops.length <= 1) return fluidStopColor(undefined);
  const parts = stops.map((stop, idx) => {
    const pct = Math.round(effortRatioForIndex(idx, stops.length) * 10000) / 100;
    return `${fluidStopColor(stop)} ${pct}%`;
  });
  return `linear-gradient(90deg, ${parts.join(", ")})`;
}

export function interpolateEffortAccent(ratio: number, options: string[]): string {
  const stops = buildEffortStops(options);
  const r = clampRatio(ratio);
  if (stops.length <= 1 || r <= 0.001) return "var(--border-strong)";
  const scaled = r * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const localT = Math.round((scaled - idx) * 100);
  const from = idx === 0 ? "var(--muted)" : fluidStopColor(stops[idx]);
  const to = fluidStopColor(stops[idx + 1]);
  if (localT <= 0) return from;
  if (localT >= 100) return to;
  return `color-mix(in srgb, ${to} ${localT}%, ${from})`;
}

export function buildEffortStops(options: string[]): Array<string | undefined> {
  const unique: string[] = [];
  for (const item of options) {
    if (item && !unique.includes(item)) unique.push(item);
  }
  return [undefined, ...unique];
}

export function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function effortIndexFromRatio(ratio: number, stopCount: number): number {
  if (stopCount <= 1) return 0;
  return Math.round(clampRatio(ratio) * (stopCount - 1));
}

export function effortRatioForIndex(index: number, stopCount: number): number {
  if (stopCount <= 1) return 0;
  return clampRatio(index / (stopCount - 1));
}

export function resolveSelectionEffortOptions(
  spec: { engine: EngineName; provider_source: ProviderSource; provider_id?: string; model?: string; effort?: string },
  discovery: DiscoverySnapshot | null,
): string[] {
  if (spec.engine === "acp") return [];
  const engineDefaults = DEFAULT_ENGINE_EFFORT_LEVELS[spec.engine] ?? [];
  if (spec.provider_source === "magpie") {
    const meta = spec.model
      ? discovery?.magpie.models.find((m) => m.id === spec.model && (!spec.provider_id || m.provider_id === spec.provider_id))
      : undefined;
    if (meta) return meta.reasoning ? (meta.reasoning_levels.length ? meta.reasoning_levels : engineDefaults) : [];
    return discovery ? [] : engineDefaults;
  }
  if (spec.provider_source === "custom") {
    const provider = discovery?.custom_providers?.find((p) => p.id === spec.provider_id);
    const meta = spec.model ? provider?.models.find((m) => m.id === spec.model) : undefined;
    if (meta) return meta.reasoning ? (meta.reasoning_levels?.length ? meta.reasoning_levels : engineDefaults) : [];
    return [];
  }
  const engineInfo = discovery?.engines.find((e) => e.engine === spec.engine);
  const targetModel = spec.model || engineInfo?.native_default_model;
  const nativeMeta = targetModel ? engineInfo?.native_models?.find((m) => m.id === targetModel) : undefined;
  if (nativeMeta) return nativeMeta.reasoning ? (nativeMeta.reasoning_levels.length ? nativeMeta.reasoning_levels : engineDefaults) : [];
  return engineDefaults;
}
