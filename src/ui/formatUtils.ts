function trimCompactNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(1).replace(/\.0$/, "");
}

export function formatTokenCount(value: number): string {
  const safe = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (safe >= 999_950) return `${trimCompactNumber(safe / 1_000_000)}M`;
  if (safe >= 1000 && safe % 1000 === 0) return `${safe / 1000}K`;
  if (safe >= 1024 && safe % 1024 === 0) return `${safe / 1024}K`;
  if (safe >= 1000) return `${trimCompactNumber(safe / 1000)}K`;
  return String(Math.round(safe));
}

export function formatLiveElapsed(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatSmartDuration(ms: number, options?: { subsecond?: boolean; wholeSeconds?: boolean }): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (safe < 1000) {
    if (options?.subsecond) return `${Math.round(safe)}ms`;
    if (options?.wholeSeconds) return "<1s";
    return `${(safe / 1000).toFixed(1)}s`;
  }
  if (!options?.wholeSeconds && safe < 59_950) {
    return `${(safe / 1000).toFixed(1)}s`;
  }
  const total = Math.round(safe / 1000);
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    if (seconds > 0) return `${hours}h ${minutes}m ${seconds}s`;
    if (minutes > 0) return `${hours}h ${minutes}m`;
    return `${hours}h`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}
