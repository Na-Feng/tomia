import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type AttentionLevel = "informational" | "critical" | null;

export interface AttentionWindowLike {
  isDestroyed(): boolean;
  isFocused(): boolean;
  flashFrame(flag: boolean): void;
}

export interface AttentionHost {
  platform: NodeJS.Platform;
  dock?: {
    bounce?: (type?: "critical" | "informational") => number;
    cancelBounce?: (id: number) => void;
  };
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export function createWindowAttention(host: AttentionHost): (window: AttentionWindowLike | undefined, level: AttentionLevel) => boolean {
  const bounces = new Map<AttentionWindowLike, number[]>();
  const briefTimers = new Map<AttentionWindowLike, ReturnType<typeof setTimeout>>();
  const lasting = new Set<AttentionWindowLike>();
  const setTimer = host.setTimer ?? setTimeout;
  const clearTimer = host.clearTimer ?? clearTimeout;

  return (window, level) => {
    if (!window) return false;
    if (level === null) {
      const timer = briefTimers.get(window);
      if (timer !== undefined) {
        clearTimer(timer);
        briefTimers.delete(window);
      }
      lasting.delete(window);
      for (const id of bounces.get(window) ?? []) host.dock?.cancelBounce?.(id);
      bounces.delete(window);
      if (!window.isDestroyed()) window.flashFrame(false);
      return true;
    }
    if (window.isDestroyed() || window.isFocused()) return false;
    if (host.platform === "darwin") {
      const id = host.dock?.bounce?.(level);
      if (typeof id === "number" && id >= 0) {
        bounces.set(window, [...(bounces.get(window) ?? []), id]);
        return true;
      }
      return false;
    }
    if (level === "informational" && lasting.has(window)) return false;
    const prevTimer = briefTimers.get(window);
    if (prevTimer !== undefined) {
      clearTimer(prevTimer);
      briefTimers.delete(window);
    }
    window.flashFrame(true);
    if (level === "critical") {
      lasting.add(window);
    } else if (host.platform === "win32") {
      const timer = setTimer(() => {
        briefTimers.delete(window);
        if (!window.isDestroyed()) window.flashFrame(false);
      }, 2_000);
      briefTimers.set(window, timer);
    }
    return true;
  };
}

export function resolveMacBundleId(execPath = process.execPath): string | undefined {
  try {
    const plist = readFileSync(resolve(dirname(execPath), "../Info.plist"), "utf8");
    return plist.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
  } catch {
    return undefined;
  }
}

export function notificationSettingsUrl(platform: NodeJS.Platform, bundleId?: string): string | undefined {
  if (platform === "darwin") {
    return bundleId
      ? `x-apple.systempreferences:com.apple.preference.notifications?id=${encodeURIComponent(bundleId)}`
      : "x-apple.systempreferences:com.apple.preference.notifications";
  }
  if (platform === "win32") return "ms-settings:notifications";
  return undefined;
}
