import type { WindowConnectionMeta } from "./types.js";
import type { PetStatusSnapshot } from "./pet-state.js";

const emptyStatus = (): PetStatusSnapshot => ({ runningCount: 0, waitingCount: 0, unreadCount: 0, errorCount: 0 });
interface ActivityEntry {
  meta: WindowConnectionMeta;
  status: PetStatusSnapshot;
  badge: number;
  updated: number;
  doneUntil: number;
}

export interface ConnectionActivity {
  meta: WindowConnectionMeta;
  status: PetStatusSnapshot;
  badge: number;
  sourceId: number;
  justDone: boolean;
  updated: number;
}

function priority(status: PetStatusSnapshot, justDone: boolean): number {
  if (status.disconnected || status.restarting) return 1;
  if (status.waitingCount) return 7;
  if (status.errorCount) return 6;
  if (justDone) return 5;
  if (status.runningCount) return 4;
  if (status.unreadCount) return 3;
  return 0;
}

export class ConnectionActivityStore {
  private entries = new Map<number, ActivityEntry>();
  private revision = 0;

  private entry(sourceId: number, meta: WindowConnectionMeta): ActivityEntry {
    let entry = this.entries.get(sourceId);
    if (!entry) {
      entry = { meta, status: emptyStatus(), badge: 0, updated: ++this.revision, doneUntil: 0 };
      this.entries.set(sourceId, entry);
    }
    return entry;
  }

  report(sourceId: number, meta: WindowConnectionMeta, status: PetStatusSnapshot, now = Date.now()): void {
    const entry = this.entry(sourceId, meta);
    const prev = entry.status;
    if (prev.runningCount > 0 && status.runningCount === 0 && status.waitingCount === 0 && status.errorCount === 0
      && !status.disconnected && status.unreadCount >= prev.unreadCount) entry.doneUntil = now + 6_000;
    if (status.runningCount > 0 || status.disconnected) entry.doneUntil = 0;
    entry.status = status;
    entry.meta = meta;
    entry.updated = ++this.revision;
  }

  setBadge(sourceId: number, meta: WindowConnectionMeta, count: number): void {
    this.entry(sourceId, meta).badge = Math.max(0, Math.min(999, Math.trunc(count)));
  }

  remove(sourceId: number): void { this.entries.delete(sourceId); }

  connections(now = Date.now()): ConnectionActivity[] {
    const grouped = new Map<string, ConnectionActivity>();
    for (const [sourceId, entry] of this.entries) {
      const justDone = entry.doneUntil > now;
      const prev = grouped.get(entry.meta.id);
      if (!prev) {
        grouped.set(entry.meta.id, { meta: entry.meta, status: { ...entry.status }, badge: entry.badge, sourceId, justDone, updated: entry.updated });
        continue;
      }
      const rank = priority(entry.status, justDone);
      const prevRank = priority(prev.status, prev.justDone);
      const counts = {
        runningCount: Math.max(prev.status.runningCount, entry.status.runningCount),
        waitingCount: Math.max(prev.status.waitingCount, entry.status.waitingCount),
        errorCount: Math.max(prev.status.errorCount, entry.status.errorCount),
        unreadCount: Math.max(prev.status.unreadCount, entry.status.unreadCount),
        ...(prev.status.disconnected && entry.status.disconnected ? { disconnected: true } : {}),
      };
      if (rank > prevRank || (rank === prevRank && entry.updated > prev.updated)) {
        prev.status = { ...entry.status };
        prev.meta = entry.meta;
        prev.sourceId = sourceId;
        prev.justDone = justDone;
        prev.updated = entry.updated;
      }
      Object.assign(prev.status, counts);
      prev.badge = Math.max(prev.badge, entry.badge);
    }
    return [...grouped.values()];
  }

  aggregate(now = Date.now()): { status: PetStatusSnapshot; selected?: ConnectionActivity; badge: number } {
    const entries = this.connections(now);
    entries.sort((a, b) => priority(b.status, b.justDone) - priority(a.status, a.justDone) || b.updated - a.updated);
    const selected = entries[0];
    const status = { ...(selected?.status ?? emptyStatus()) };
    for (const key of ["runningCount", "waitingCount", "unreadCount", "errorCount"] as const) {
      status[key] = entries.reduce((sum, entry) => sum + entry.status[key], 0);
    }
    return { status, selected, badge: Math.min(999, entries.reduce((sum, entry) => sum + entry.badge, 0)) };
  }

  nextExpiry(now = Date.now()): number | undefined {
    const pending = [...this.entries.values()].map((entry) => entry.doneUntil).filter((at) => at > now);
    return pending.length ? Math.min(...pending) : undefined;
  }
}
