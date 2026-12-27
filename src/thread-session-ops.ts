import { randomUUID } from "node:crypto";
import type { EngineAdapter, EngineName, SessionSpec, ThreadRecord, ResolvedImageAttachment, ImageAttachment } from "./types.js";
import type { ActiveThread, PendingMessage, ThreadManagerOptions } from "./thread-utils.js";
import { closeRemainingTools, flushThinkingSegment, normalizeThreadRecord, persistThreadQueue, DEFAULT_IDLE_SUSPEND_MS } from "./thread-utils.js";
import { buildStructuredHandoff, compactSessionNative, hotHandoffForThread } from "./thread-handoff.js";
import { errorMessage } from "./log.js";

export interface ThreadHostOps {
  options: ThreadManagerOptions;
  active: Map<string, ActiveThread>;
  adapter(engine: EngineName): EngineAdapter;
  sessionSpec(thread: ThreadRecord): SessionSpec;
  saveThread(thread: ThreadRecord, type: string, extra?: Record<string, unknown>): void;
  requireThread(id: string): ThreadRecord;
  emitQueueState(threadId: string, queue: Array<{ id: string; text: string; created_at: string; images?: ImageAttachment[] }>): void;
}

export function failActiveTurn(host: ThreadHostOps, thread: ThreadRecord, active: ActiveThread, error: unknown): void {
  host.options.approvals.cancelPendingForWorker(thread.worker_id, "Turn failed");
  closeRemainingTools(host.options.db, thread.id, active, "interrupted");
  active.running = false;
  thread.status = "ERROR";
  thread.error = errorMessage(error);
  host.saveThread(thread, "thread.failed", { error: thread.error });
}

export async function applyHandoffPrompt(host: ThreadHostOps, thread: ThreadRecord, promptText: string): Promise<string> {
  const handoff = await buildStructuredHandoff({ db: host.options.db, artifacts: host.options.artifacts, thread, excludeLastUser: true });
  thread.needs_context_handoff = false;
  if (!handoff.promptPrefix) return promptText;
  host.options.db.appendThreadItemWithEvent(thread.id, "notice", {
    kind: "handoff", message: "已将结构化上下文交接至新引擎会话", detail: handoff.summaryPreview,
    ...(handoff.artifactUri ? { artifact_uri: handoff.artifactUri } : {}), stats: handoff.stats,
  }, { worker_id: thread.worker_id });
  host.options.log.info("thread.handoff", { thread_id: thread.id, ...handoff.stats });
  return `${handoff.promptPrefix}\n\n[Current request]\n${promptText}`;
}

export function enqueuePending(host: ThreadHostOps, active: ActiveThread, threadId: string, message: { text: string; images?: ResolvedImageAttachment[] }, front = false): void {
  const pending: PendingMessage = {
    id: randomUUID(), text: message.text, created_at: new Date().toISOString(),
    ...(message.images?.length ? { images: message.images } : {}),
  };
  if (front) active.queue.unshift(pending);
  else active.queue.push(pending);
  persistThreadQueue(host.options.db, threadId, active.queue);
  host.emitQueueState(threadId, active.queue);
}

export const DEFAULT_TURN_STALL_MS = 30 * 60 * 1000;

export interface LiveStreamSnapshot {
  delta?: string;
  thinking?: string;
  thinking_started_at?: number;
  tool_outputs?: Record<string, string>;
}

export async function reapStalledTurnsOp(host: ThreadHostOps, now = Date.now(), stallMs = DEFAULT_TURN_STALL_MS): Promise<number> {
  let count = 0;
  for (const [threadId, active] of [...host.active]) {
    if (!active.running || active.pendingApprovals > 0 || active.inRetry) continue;
    if (now - active.lastActivityAt < stallMs) continue;
    const idleMinutes = Math.max(1, Math.round((now - active.lastActivityAt) / 60_000));
    host.active.delete(threadId);
    active.running = false;
    count += 1;
    const thread = host.options.db.get<ThreadRecord>("thread", threadId);
    if (thread) {
      flushThinkingSegment(host.options.db, threadId, active, thread.worker_id);
      closeRemainingTools(host.options.db, threadId, active, "interrupted");
      const message = `回合长时间无响应（超过 ${idleMinutes} 分钟），已自动中止，可重新发送或继续对话。`;
      const item = host.options.db.appendThreadItem(threadId, "notice", { kind: "error", error_kind: "turn_stalled", message });
      thread.status = "ERROR";
      thread.error = message;
      thread.updated_at = new Date().toISOString();
      host.saveThread(thread, "thread.failed", { thread_id: threadId, error: message, item });
    }
    await active.adapter.close(active.handle).catch(() => undefined);
    host.options.log.warn("thread.turn.stalled", { thread_id: threadId, engine: active.adapter.engine, idle_ms: now - active.lastActivityAt });
  }
  return count;
}

export function buildLiveSnapshotsOp(host: ThreadHostOps): Record<string, LiveStreamSnapshot> {
  const result: Record<string, LiveStreamSnapshot> = {};
  for (const [threadId, active] of host.active) {
    if (!active.running) continue;
    const toolOutputs: Record<string, string> = {};
    for (const [key, value] of active.toolOutputBuffers) {
      if (value) toolOutputs[`${threadId}:${key}`] = value;
    }
    const snap: LiveStreamSnapshot = {
      ...(active.segmentText ? { delta: active.segmentText } : {}),
      ...(active.thinkingText ? { thinking: active.thinkingText, ...(active.thinkingStartedAt ? { thinking_started_at: active.thinkingStartedAt } : {}) } : {}),
      ...(Object.keys(toolOutputs).length > 0 ? { tool_outputs: toolOutputs } : {}),
    };
    if (snap.delta || snap.thinking || snap.tool_outputs) result[threadId] = snap;
  }
  return result;
}

export async function reapIdleSessionsOp(host: ThreadHostOps, now = Date.now()): Promise<number> {
  const idleMs = host.options.idleSuspendMs ?? DEFAULT_IDLE_SUSPEND_MS;
  let count = 0;
  for (const [threadId, active] of [...host.active]) {
    if (active.running || active.queue.length > 0 || active.pendingApprovals > 0) continue;
    if (now - active.lastActivityAt < idleMs) continue;
    host.active.delete(threadId);
    count += 1;
    await active.adapter.suspend(active.handle).catch(() => active.adapter.close(active.handle));
    host.options.log.info("thread.suspended", { thread_id: threadId, engine: active.adapter.engine, idle_ms: now - active.lastActivityAt });
  }
  return count;
}

export async function nativeCompactOp(host: ThreadHostOps, id: string, focus?: string): Promise<{ thread: ThreadRecord; summary?: string }> {
  const thread = normalizeThreadRecord(host.requireThread(id), host.options.paths.project);
  if (thread.status === "ARCHIVED") throw new Error("已归档会话不能压缩上下文");
  if (["RUNNING", "WAITING_APPROVAL", "WAITING_INPUT"].includes(thread.status)) throw new Error("当前回合正在执行或等待确认，请停止后再压缩上下文");
  const adapter = host.adapter(thread.engine);
  if (typeof adapter.compact !== "function") throw new Error(`当前引擎（${thread.engine}）不支持原生上下文压缩，请使用 /handoff 生成交接摘要并开启新会话`);
  const active = host.active.get(id);
  if (!active && !thread.engine_session_ref) throw new Error("当前会话尚未建立引擎上下文，无需压缩");
  host.options.onPhase?.({ thread_id: id, phase: "compacting" });
  if (active) active.suppressCompactNotice = (active.suppressCompactNotice ?? 0) + 1;
  const result = await compactSessionNative({ adapter, ...(active ? { activeHandle: active.handle } : {}), openIsolated: () => adapter.resume(thread.engine_session_ref!, host.sessionSpec(thread)), ...(focus ? { focus } : {}) });
  if (active) { active.highContextHinted = false; active.lowCacheAlerted = false; active.skipLowCacheOnce = true; }
  if (thread.usage) {
    thread.usage = { ...thread.usage, low_cache_streak: 0 };
    delete thread.usage.context_tokens;
  }
  thread.updated_at = new Date().toISOString();
  host.saveThread(thread, "thread.updated");
  return result.summary ? { thread, summary: result.summary } : { thread };
}

export async function generateHotHandoffSummaryOp(host: ThreadHostOps, id: string, options: { focus?: string; explicit?: boolean } = {}): Promise<{ summary: string; artifactUri: string; source: string } | undefined> {
  const thread = host.requireThread(id);
  const items = host.options.db.listThreadItems(id);
  const adapter = host.adapter(thread.engine);
  const active = host.active.get(id);
  return hotHandoffForThread({
    thread, items, adapter, artifacts: host.options.artifacts, ...(active ? { activeHandle: active.handle } : {}),
    closeIdleActive: async () => {
      if (!active || active.running) return;
      await active.adapter.close(active.handle).catch(() => undefined);
      host.active.delete(id);
    },
    openIsolated: () => adapter.resume(thread.engine_session_ref!, host.sessionSpec(thread)),
    ...(options.focus ? { focus: options.focus } : {}), ...(options.explicit !== undefined ? { explicit: options.explicit } : {}),
    onFailure: (reason) => host.options.log.warn("thread.hot_handoff.failed", { thread_id: id, error: reason }),
  });
}
