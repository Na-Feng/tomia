import type { ThreadRecord } from "../types.js";

export const OPEN_THREAD_TABS_KEY = "tomia.workbench.openTabs";
export const MAX_OPEN_THREAD_TABS = 10;

export interface OpenThreadTab {
  id: string;
  pinned?: boolean;
  lastActiveAt: number;
}

function isBusyThread(thread: ThreadRecord | undefined): boolean {
  return Boolean(thread && (thread.status === "RUNNING" || thread.status === "WAITING_APPROVAL" || thread.status === "WAITING_INPUT"));
}

export function loadOpenThreadTabs(): OpenThreadTab[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(OPEN_THREAD_TABS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: OpenThreadTab[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { id?: unknown; pinned?: unknown; lastActiveAt?: unknown };
      if (typeof rec.id !== "string" || !rec.id || seen.has(rec.id)) continue;
      seen.add(rec.id);
      out.push({
        id: rec.id,
        ...(rec.pinned === true ? { pinned: true } : {}),
        lastActiveAt: typeof rec.lastActiveAt === "number" && Number.isFinite(rec.lastActiveAt) ? rec.lastActiveAt : 0,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function saveOpenThreadTabs(tabs: readonly OpenThreadTab[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(OPEN_THREAD_TABS_KEY, JSON.stringify(tabs));
  } catch {
    // Ignore storage quota or private mode errors.
  }
}

export function openThreadTab(
  tabs: readonly OpenThreadTab[],
  threadId: string,
  threads: readonly ThreadRecord[],
  now = Date.now(),
  maxTabs = MAX_OPEN_THREAD_TABS,
): OpenThreadTab[] {
  const existingIdx = tabs.findIndex((t) => t.id === threadId);
  if (existingIdx >= 0) {
    const current = tabs[existingIdx]!;
    if (current.lastActiveAt === now) return [...tabs];
    return tabs.map((t, idx) => (idx === existingIdx ? { ...t, lastActiveAt: now } : t));
  }
  const next: OpenThreadTab[] = [...tabs, { id: threadId, lastActiveAt: now }];
  if (next.length <= maxTabs) return next;
  const byId = new Map(threads.map((t) => [t.id, t]));
  while (next.length > maxTabs) {
    let evictIdx = -1;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (let i = 0; i < next.length; i++) {
      const candidate = next[i]!;
      if (candidate.id === threadId || candidate.pinned || isBusyThread(byId.get(candidate.id))) continue;
      if (candidate.lastActiveAt < oldestTs) {
        oldestTs = candidate.lastActiveAt;
        evictIdx = i;
      }
    }
    if (evictIdx < 0) break;
    next.splice(evictIdx, 1);
  }
  return next;
}

export function pruneThreadTabs(tabs: readonly OpenThreadTab[], threads: readonly ThreadRecord[]): OpenThreadTab[] {
  const activeIds = new Set(threads.filter((t) => t.status !== "ARCHIVED").map((t) => t.id));
  const filtered = tabs.filter((t) => activeIds.has(t.id));
  return filtered.length === tabs.length ? [...tabs] : filtered;
}

export function closeThreadTab(
  tabs: readonly OpenThreadTab[],
  threadId: string,
  activeThreadId: string | null,
): { tabs: OpenThreadTab[]; nextActiveId: string | null | undefined } {
  const idx = tabs.findIndex((t) => t.id === threadId);
  if (idx < 0) return { tabs: [...tabs], nextActiveId: undefined };
  const next = tabs.filter((t) => t.id !== threadId);
  if (activeThreadId !== threadId) return { tabs: next, nextActiveId: undefined };
  const neighbor = next[idx] ?? next[idx - 1];
  return { tabs: next, nextActiveId: neighbor ? neighbor.id : null };
}

export function togglePinThreadTab(tabs: readonly OpenThreadTab[], threadId: string): OpenThreadTab[] {
  const idx = tabs.findIndex((t) => t.id === threadId);
  if (idx < 0) return [...tabs];
  const toggled: OpenThreadTab = tabs[idx]!.pinned
    ? { id: tabs[idx]!.id, lastActiveAt: tabs[idx]!.lastActiveAt }
    : { ...tabs[idx]!, pinned: true };
  const rest = tabs.filter((t) => t.id !== threadId);
  const pinned = rest.filter((t) => t.pinned);
  const unpinned = rest.filter((t) => !t.pinned);
  return toggled.pinned ? [...pinned, toggled, ...unpinned] : [...pinned, toggled, ...unpinned];
}

export function closeOtherThreadTabs(tabs: readonly OpenThreadTab[], keepId: string): OpenThreadTab[] {
  return tabs.filter((t) => t.id === keepId || Boolean(t.pinned));
}

export function closeIdleThreadTabs(
  tabs: readonly OpenThreadTab[],
  threads: readonly ThreadRecord[],
  activeThreadId: string | null,
): OpenThreadTab[] {
  const byId = new Map(threads.map((t) => [t.id, t]));
  return tabs.filter((t) => t.id === activeThreadId || Boolean(t.pinned) || isBusyThread(byId.get(t.id)));
}
