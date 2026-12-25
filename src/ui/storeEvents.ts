import type { AssistantRecord, CollabConfig, FusionConfig, QueuedMessageSummary, EventRecord, ThreadItemRecord, ThreadRecord, ThreadUsage } from "../types.js";
import { notifyDesktopEvent, type DesktopFocusTarget } from "./desktop.js";
import { isThreadFocusedOnScreen } from "./notifications.js";
import type { StreamStats, WorkbenchState } from "./storeTypes.js";
import { rpc } from "./api.js";

export interface StoreEventsHost {
  state: WorkbenchState;
  set(partial: Partial<WorkbenchState>): void;
  lastStreamActivityAt: number;
  deltaQueue: Map<string, string>;
  thinkingQueue: Map<string, { text: string; startedAt: number }>;
  toolOutputQueue: Map<string, string>;
  pipeline: { scheduleEventRefresh(event: EventRecord): void };
  startStreamStats(threadId: string): void;
  clearStreamStats(threadId: string): void;
  loadThread(threadId: string): Promise<void>;
  refreshWorkspace(threadId: string): Promise<void>;
  startNewThreadDraft(): void;
  threadsVersion: number;
  scheduleThreadsRefresh(): void;
  scheduleThreadReload(threadId: string): void;
  onThreadItemEvent?: (threadId: string, item: ThreadItemRecord) => void;
  onNotificationClick?: (target: DesktopFocusTarget) => void;
}

export function reconcileThreadsList(prev: ThreadRecord[], incoming: ThreadRecord[]): ThreadRecord[] {
  const byId = new Map(prev.map((row) => [row.id, row]));
  const next = incoming.map((item) => {
    const existing = byId.get(item.id);
    return existing && JSON.stringify(existing) === JSON.stringify(item) ? existing : item;
  });
  if (next.length === prev.length && next.every((item, idx) => item === prev[idx])) return prev;
  return next;
}

export function patchThreadInList(threads: ThreadRecord[], threadId: string, patch: Partial<ThreadRecord>): ThreadRecord[] {
  const index = threads.findIndex((row) => row.id === threadId);
  if (index < 0) return threads;
  const current = threads[index]!;
  const updated: ThreadRecord = { ...current, ...patch };
  if (JSON.stringify(current) === JSON.stringify(updated)) return threads;
  return threads.map((row, idx) => (idx === index ? updated : row));
}

function applyThreadPatch(host: StoreEventsHost, threadId: string, patch: Partial<ThreadRecord>): void {
  host.threadsVersion += 1;
  const threads = patchThreadInList(host.state.threads, threadId, patch);
  if (threads !== host.state.threads) host.set({ threads });
}

function addUnreadThread(list: string[] | undefined, threadId: string): string[] | undefined {
  const current = list ?? [];
  if (current.includes(threadId)) return undefined;
  return [...current, threadId];
}

function removeUnreadThread(list: string[] | undefined, threadId: string): string[] | undefined {
  const current = list ?? [];
  if (!current.includes(threadId)) return undefined;
  return current.filter((id) => id !== threadId);
}

export function applyDurableEvent(host: StoreEventsHost, event: EventRecord): void {
  host.lastStreamActivityAt = Date.now();
  if (event.seq <= host.state.appliedSeq) return;
  host.set({ appliedSeq: event.seq });
  const threadId = typeof event.payload.thread_id === "string" ? event.payload.thread_id : undefined;
  const eventThread = threadId ? host.state.threads.find((thread) => thread.id === threadId) : host.state.threads.find((thread) => thread.worker_id === event.worker_id);
  const taskId = typeof event.payload.task_id === "string" ? event.payload.task_id : event.task_id;
  const eventTask = taskId ? (host.state.tasks ?? []).find((task) => task.id === taskId) : undefined;
  const notifyEvent = threadId || !eventThread ? event : { ...event, payload: { ...event.payload, thread_id: eventThread.id } };
  notifyDesktopEvent(notifyEvent, { threadTitle: eventThread?.title, taskTitle: eventTask?.brief.title }, host.onNotificationClick);
  if (threadId && event.type === "thread.running") {
    host.startStreamStats(threadId);
    applyThreadPatch(host, threadId, { status: "RUNNING", error: undefined });
    const nextUnread = removeUnreadThread(host.state.unreadCompletedThreadIds, threadId);
    const existingPhase = host.state.livePhaseByThread[threadId];
    const nextPhase = existingPhase && existingPhase.phase !== "starting"
      ? existingPhase
      : { phase: event.payload.cold_start === true ? "starting" as const : "thinking" as const };
    host.set({
      livePhaseByThread: { ...host.state.livePhaseByThread, [threadId]: nextPhase },
      promptSuggestionByThread: { ...host.state.promptSuggestionByThread, [threadId]: undefined },
      ...(nextUnread ? { unreadCompletedThreadIds: nextUnread } : {}),
    });
  }
  if (threadId && event.type === "thread.waiting") {
    host.threadsVersion += 1;
    const stat = host.state.streamStatsByThread[threadId];
    if (stat && stat.pauseStartedAt === undefined) host.set({ streamStatsByThread: { ...host.state.streamStatsByThread, [threadId]: { ...stat, pauseStartedAt: Date.now() } } });
  }
  if (threadId && event.type === "thread.resumed") {
    applyThreadPatch(host, threadId, { status: "RUNNING" });
    const stat = host.state.streamStatsByThread[threadId];
    if (stat?.pauseStartedAt !== undefined) {
      host.set({ streamStatsByThread: { ...host.state.streamStatsByThread, [threadId]: { ...stat, pausedMs: stat.pausedMs + Date.now() - stat.pauseStartedAt, pauseStartedAt: undefined } } });
    }
  }
  if (threadId && (event.type === "thread.idle" || event.type === "thread.failed")) {
    host.clearStreamStats(threadId);
    host.thinkingQueue.delete(threadId);
    const outputs = { ...host.state.liveToolOutputByKey };
    for (const key of Object.keys(outputs)) if (key.startsWith(`${threadId}:`)) delete outputs[key];
    applyThreadPatch(host, threadId, {
      status: event.type === "thread.idle" ? "IDLE" : "ERROR",
      ...(event.type === "thread.failed" && typeof event.payload.error === "string" ? { error: event.payload.error } : {}),
    });
    const markUnread = event.type === "thread.idle"
      && event.payload.outcome === "done"
      && !threadId.startsWith("ptask:")
      && !isThreadFocusedOnScreen(host.state.activeThreadId ?? null, host.state.activeKind ?? "thread", host.state.route?.view ?? "workbench", threadId);
    const nextUnread = markUnread ? addUnreadThread(host.state.unreadCompletedThreadIds, threadId) : undefined;
    host.set({
      livePhaseByThread: { ...host.state.livePhaseByThread, [threadId]: undefined },
      liveThinkingByThread: { ...host.state.liveThinkingByThread, [threadId]: undefined },
      liveToolOutputByKey: outputs,
      ...(nextUnread ? { unreadCompletedThreadIds: nextUnread } : {}),
      ...(event.type === "thread.failed" ? { promptSuggestionByThread: { ...host.state.promptSuggestionByThread, [threadId]: undefined } } : {}),
    });
  }
  if (event.type === "fusion.config.saved" && event.payload.config) { host.set({ fusionConfig: event.payload.config as FusionConfig }); return; }
  if (event.type === "assistant.saved" && event.payload.assistant) {
    const saved = event.payload.assistant as AssistantRecord;
    const rest = host.state.assistants.filter((item) => item.id !== saved.id);
    host.set({ assistants: [saved, ...rest].sort((a, b) => b.updated_at.localeCompare(a.updated_at)) });
    return;
  }
  if (event.type === "assistant.deleted" && typeof event.payload.assistant_id === "string") {
    host.set({ assistants: host.state.assistants.filter((item) => item.id !== event.payload.assistant_id) });
    return;
  }
  if (event.type.startsWith("collab.")) {
    if (event.type === "collab.config.saved" && event.payload.config) host.set({ collabConfig: event.payload.config as CollabConfig });
    else {
      if (event.type === "collab.completed" && threadId && !isThreadFocusedOnScreen(host.state.activeThreadId ?? null, host.state.activeKind ?? "thread", host.state.route?.view ?? "workbench", threadId)) {
        const nextUnread = addUnreadThread(host.state.unreadCompletedThreadIds, threadId);
        if (nextUnread) host.set({ unreadCompletedThreadIds: nextUnread });
      }
      host.threadsVersion += 1;
      host.scheduleThreadsRefresh();
      if (threadId && threadId === host.state.activeThreadId) {
        host.scheduleThreadReload(threadId);
        void host.refreshWorkspace(threadId);
      }
    }
    return;
  }
  if (event.type === "thread.usage" && threadId) {
    if (host.state.threads.some((item) => item.id === threadId)) {
      const patch: Partial<ThreadRecord> = {};
      if (event.payload.usage && typeof event.payload.usage === "object") patch.usage = event.payload.usage as ThreadUsage;
      if (event.payload.fusion_usage && typeof event.payload.fusion_usage === "object") patch.fusion_usage = event.payload.fusion_usage as ThreadRecord["fusion_usage"];
      if (event.payload.assistant_usage && typeof event.payload.assistant_usage === "object") patch.assistant_usage = event.payload.assistant_usage as ThreadRecord["assistant_usage"];
      if (Object.keys(patch).length > 0) applyThreadPatch(host, threadId, patch);
    } else {
      host.scheduleThreadsRefresh();
    }
    return;
  }
  if (event.type === "thread.session_opened") return;
  if (event.type === "thread.item" && threadId && event.payload.item) {
    const item = event.payload.item as ThreadItemRecord;
    host.onThreadItemEvent?.(threadId, item);
    const patch: Partial<WorkbenchState> = {
      itemsByThread: buildMergedItemsByThread(host.state.itemsByThread, threadId, item),
    };
    if (item.kind === "assistant") {
      host.deltaQueue.delete(threadId);
      if (host.state.liveDeltaByThread[threadId]) {
        patch.liveDeltaByThread = { ...host.state.liveDeltaByThread, [threadId]: "" };
      }
    }
    if (item.kind === "thinking") {
      host.thinkingQueue.delete(threadId);
      if (host.state.liveThinkingByThread[threadId] !== undefined) {
        patch.liveThinkingByThread = { ...host.state.liveThinkingByThread, [threadId]: undefined };
      }
    }
    if (item.kind === "tool" && item.item_key && item.data.status !== "running") {
      const key = `${threadId}:${item.item_key}`;
      host.toolOutputQueue.delete(key);
      if (host.state.liveToolOutputByKey[key]) {
        const outputs = { ...host.state.liveToolOutputByKey };
        delete outputs[key];
        patch.liveToolOutputByKey = outputs;
      }
    }
    if (item.kind === "notice" && item.data.kind === "error") {
      host.clearStreamStats(threadId);
      host.threadsVersion += 1;
      const threads = patchThreadInList(host.state.threads, threadId, {
        status: "ERROR",
        ...(typeof item.data.message === "string" ? { error: item.data.message } : {}),
      });
      if (threads !== host.state.threads) patch.threads = threads;
      if (host.state.livePhaseByThread[threadId]) {
        patch.livePhaseByThread = { ...host.state.livePhaseByThread, [threadId]: undefined };
      }
    }
    host.set(patch);
    const threadKnown = host.state.threads.some((row) => row.id === threadId);
    if (!threadId.startsWith("ptask:") && (!threadKnown || item.kind === "user" || item.kind === "notice")) {
      host.scheduleThreadsRefresh();
    }
    return;
  }
  if (event.type === "thread.queue" && threadId) {
    const queued = Array.isArray(event.payload.queued_messages) ? event.payload.queued_messages as QueuedMessageSummary[] : [];
    host.set({ queuedByThread: { ...host.state.queuedByThread, [threadId]: queued } });
    return;
  }
  if (event.type === "thread.deleted" && threadId) {
    host.threadsVersion += 1;
    const wasArchived = event.payload.was_archived === true;
    const nextUnread = removeUnreadThread(host.state.unreadCompletedThreadIds, threadId);
    host.set({
      threads: host.state.threads.filter((item) => item.id !== threadId),
      archivedRevision: (host.state.archivedRevision ?? 0) + 1,
      ...(nextUnread ? { unreadCompletedThreadIds: nextUnread } : {}),
      ...(wasArchived ? { archivedCount: Math.max(0, (host.state.archivedCount ?? 0) - 1) } : {}),
    });
    if (host.state.activeThreadId === threadId) host.startNewThreadDraft();
    return;
  }
  if (event.type === "thread.archived" && threadId) {
    host.threadsVersion += 1;
    const existed = host.state.threads.some((item) => item.id === threadId);
    const nextUnread = removeUnreadThread(host.state.unreadCompletedThreadIds, threadId);
    host.set({
      ...(existed ? { threads: host.state.threads.filter((item) => item.id !== threadId), archivedCount: (host.state.archivedCount ?? 0) + 1 } : {}),
      ...(nextUnread ? { unreadCompletedThreadIds: nextUnread } : {}),
      archivedRevision: (host.state.archivedRevision ?? 0) + 1,
    });
    if (host.state.activeThreadId === threadId) host.startNewThreadDraft();
    host.scheduleThreadsRefresh();
    return;
  }
  if (event.type === "thread.restored" && threadId) {
    host.threadsVersion += 1;
    const existed = host.state.threads.some((item) => item.id === threadId);
    host.set({
      ...(!existed ? { archivedCount: Math.max(0, (host.state.archivedCount ?? 0) - 1) } : {}),
      archivedRevision: (host.state.archivedRevision ?? 0) + 1,
    });
    host.scheduleThreadsRefresh();
    return;
  }
  if (event.type === "thread.compacted" && threadId && host.state.livePhaseByThread[threadId]) {
    host.set({ livePhaseByThread: { ...host.state.livePhaseByThread, [threadId]: undefined } });
  }
  if (event.type.startsWith("thread.")) {
    host.threadsVersion += 1;
    host.scheduleThreadsRefresh();
    if (threadId && threadId === host.state.activeThreadId) host.scheduleThreadReload(threadId);
    return;
  }
  if (
    event.type.startsWith("approval.") || event.type.startsWith("run.") || event.type.startsWith("task.") ||
    event.type.startsWith("worker.") || event.type === "usage.reported"
  ) {
    host.pipeline.scheduleEventRefresh(event);
  }
}

export async function refreshThreadsListOp(
  host: StoreEventsHost,
  fetcher: () => Promise<ThreadRecord[]> = () => rpc<ThreadRecord[]>("thread.list"),
): Promise<void> {
  const version = ++host.threadsVersion;
  try {
    const threads = await fetcher();
    if (host.threadsVersion !== version) return;
    const merged = reconcileThreadsList(host.state.threads, threads);
    if (merged !== host.state.threads) host.set({ threads: merged });
  } catch { /* ignore transient error */ }
}

export function mergeThreadItemList(existing: ThreadItemRecord[], item: ThreadItemRecord): ThreadItemRecord[] {
  const index = existing.findIndex((row) => row.seq === item.seq || (item.item_key && row.item_key === item.item_key));
  return index >= 0 ? existing.map((row, idx) => (idx === index ? item : row)) : [...existing, item].sort((a, b) => a.seq - b.seq);
}

export function mergeLoadedThreadItems(serverItems: ThreadItemRecord[], inflightItems: readonly ThreadItemRecord[]): ThreadItemRecord[] {
  if (inflightItems.length === 0) return serverItems;
  let merged = serverItems;
  for (const item of inflightItems) merged = mergeThreadItemList(merged, item);
  return merged;
}

function buildMergedItemsByThread(
  itemsByThread: WorkbenchState["itemsByThread"],
  threadId: string,
  item: ThreadItemRecord,
): WorkbenchState["itemsByThread"] {
  const existing = itemsByThread[threadId] ?? [];
  return { ...itemsByThread, [threadId]: mergeThreadItemList(existing, item) };
}

export function mergeThreadItem(host: StoreEventsHost, threadId: string, item: ThreadItemRecord): void {
  host.set({ itemsByThread: buildMergedItemsByThread(host.state.itemsByThread, threadId, item) });
}

function estimateStreamTokens(text: string): number {
  const cjk = text.match(/[\u3400-\u9fff\uf900-\ufaff]/g)?.length ?? 0;
  return cjk * 0.7 + (text.length - cjk) * 0.28;
}

export function buildStreamFlushPatch(
  state: WorkbenchState,
  queues: {
    deltaQueue: Map<string, string>;
    thinkingQueue: Map<string, { text: string; startedAt: number }>;
    toolOutputQueue: Map<string, string>;
    rateSamples: Map<string, Array<{ ts: number; tokens: number }>>;
    lastRateAt: Map<string, number>;
  },
  now = Date.now(),
): Partial<WorkbenchState> {
  const patch: Partial<WorkbenchState> = {};
  let phases = state.livePhaseByThread;
  let phasesDirty = false;
  let thinking = state.liveThinkingByThread;
  let thinkingDirty = false;
  if (queues.thinkingQueue.size > 0) {
    thinking = { ...thinking };
    thinkingDirty = true;
    for (const [tid, chunk] of queues.thinkingQueue) {
      const existing = thinking[tid];
      thinking[tid] = { text: (existing?.text ?? "") + chunk.text, startedAt: existing?.startedAt ?? chunk.startedAt };
      if (phases[tid] !== undefined) {
        if (!phasesDirty) { phases = { ...phases }; phasesDirty = true; }
        phases[tid] = undefined;
      }
    }
  }
  if (queues.toolOutputQueue.size > 0) {
    const outputs = { ...state.liveToolOutputByKey };
    for (const [key, chunk] of queues.toolOutputQueue) outputs[key] = ((outputs[key] ?? "") + chunk).slice(-16000);
    patch.liveToolOutputByKey = outputs;
  }
  if (queues.deltaQueue.size > 0) {
    const next = { ...state.liveDeltaByThread };
    let stats = state.streamStatsByThread;
    let statsDirty = false;
    for (const [tid, chunk] of queues.deltaQueue) {
      next[tid] = (next[tid] ?? "") + chunk;
      if (phases[tid] !== undefined) {
        if (!phasesDirty) { phases = { ...phases }; phasesDirty = true; }
        phases[tid] = undefined;
      }
      if (thinking[tid] !== undefined) {
        if (!thinkingDirty) { thinking = { ...thinking }; thinkingDirty = true; }
        delete thinking[tid];
      }
      const tokens = estimateStreamTokens(chunk);
      const existing = stats[tid];
      const stat: StreamStats = existing ? { ...existing } : { startedAt: now, pausedMs: 0, estTokens: 0 };
      const firstDelta = stat.firstDeltaAt === undefined;
      if (firstDelta) stat.firstDeltaAt = now;
      stat.estTokens += tokens;
      const samples = (queues.rateSamples.get(tid) ?? []).filter((sample) => now - sample.ts <= 3000);
      samples.push({ ts: now, tokens });
      queues.rateSamples.set(tid, samples);
      const elapsedMs = Math.max(250, now - (samples[0]?.ts ?? now));
      const windowTokens = samples.reduce((sum, sample) => sum + sample.tokens, 0);
      const instant = windowTokens / (elapsedMs / 1000);
      const lastAt = queues.lastRateAt.get(tid);
      const rateDue = lastAt === undefined || now - lastAt >= 250;
      if (rateDue) {
        const prev = stat.liveTokensPerSec;
        const smoothed = prev !== undefined ? prev * 0.7 + instant * 0.3 : instant;
        stat.liveTokensPerSec = Math.round(smoothed * 10) / 10;
        queues.lastRateAt.set(tid, now);
      }
      if (firstDelta || rateDue || !existing) {
        if (!statsDirty) { stats = { ...stats }; statsDirty = true; }
        stats[tid] = stat;
      }
    }
    patch.liveDeltaByThread = next;
    if (statsDirty) patch.streamStatsByThread = stats;
  }
  if (phasesDirty) patch.livePhaseByThread = phases;
  if (thinkingDirty) patch.liveThinkingByThread = thinking;
  return patch;
}
