import { randomUUID } from "node:crypto";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "./attachments.js";
import { loadPersistedThreadQueue, persistThreadQueue, queueSummaries, type TurnStartupGate } from "./thread-utils.js";
import type { ThreadHostOps } from "./thread-session-ops.js";
import type { ActiveThread, PendingMessage } from "./thread-utils.js";
import type { ContextAttachment, ImageAttachment, QueuedMessageSummary, ResolvedImageAttachment, ThreadRecord } from "./types.js";

export interface ThreadQueueHost extends ThreadHostOps {
  imageAborts: Map<string, AbortController>;
  imageQueues: Map<string, PendingMessage[]>;
  startup: TurnStartupGate;
  enqueue(active: ActiveThread, threadId: string, message: { text: string; images?: ResolvedImageAttachment[]; attachments?: ContextAttachment[]; assistants?: string[] }, front?: boolean): void;
  startTurn(thread: ThreadRecord, input: { text: string; images?: ResolvedImageAttachment[]; attachments?: ContextAttachment[]; assistants?: string[] }, queueRest?: PendingMessage[]): Promise<void>;
}

export async function sendMessageOp(
  host: ThreadQueueHost,
  id: string,
  input: { text: string; images?: ImageAttachment[]; attachments?: ContextAttachment[]; assistants?: string[]; delivery?: "queue" | "steer" | "interrupt" },
): Promise<{ thread: ThreadRecord; item: import("./types.js").ThreadItemRecord; delivery: string; reason?: string }> {
  await host.startup.wait(id);
  const thread = host.requireThread(id);
  if (thread.status === "ARCHIVED") throw new Error(`Thread is archived: ${id}`);
  const text = input.text.trim();
  const images = input.images ?? [];
  const attachments = input.attachments ?? [];
  const assistants = input.assistants ?? [];
  if (assistants.length > 0) host.options.validateAssistantDispatch?.(thread, assistants);
  if (!text && images.length === 0 && attachments.length === 0 && assistants.length === 0) throw new Error("Message text or images required");
  if (images.length > 5) throw new Error("At most 5 images per message");
  if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new Error(`At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`);
  const resolvedImages: ResolvedImageAttachment[] = images.map((img) => ({
    ...img, local_path: host.options.artifacts.pathFor(img.uri),
  }));
  if (thread.title === "新会话") {
    const cleanTitleText = text.replace(/<pasted-content\s+label="([^"]*)"[^>]*>\n?/g, "$1 ").replace(/<\/pasted-content>/g, "").replace(/\s+/g, " ").trim();
    thread.title = (cleanTitleText.slice(0, 32) || (attachments.length ? `附件：${attachments[0]?.name ?? "文件"}` : "图片对话"));
  }
  thread.updated_at = new Date().toISOString();
  thread.error = undefined;
  const userItem = host.options.db.appendThreadItem(id, "user", { text, images, ...(attachments.length ? { attachments } : {}), ...(assistants.length ? { assistant_ids: assistants } : {}) });
  host.saveThread(thread, "thread.item", { thread_id: id, item: userItem });

  const active = host.active.get(id);
  const delivery = input.delivery ?? (active?.running ? "steer" : "queue");
  if (host.imageAborts.has(id)) {
    const pending: PendingMessage = { id: randomUUID(), created_at: new Date().toISOString(), text, ...(resolvedImages.length ? { images: resolvedImages } : {}), ...(attachments.length ? { attachments } : {}), ...(assistants.length ? { assistants } : {}) };
    const queue = host.imageQueues.get(id) ?? [];
    if (delivery === "interrupt") {
      queue.unshift(pending);
      host.imageAborts.get(id)?.abort();
    } else {
      queue.push(pending);
    }
    host.imageQueues.set(id, queue);
    persistThreadQueue(host.options.db, id, queue);
    host.emitQueueState(id, queue);
    return { thread, item: userItem, delivery: delivery === "interrupt" ? "interrupt" : "queued" };
  }
  if (!active?.running && host.options.isAssistantBusy?.(id)) {
    const pending: PendingMessage = { id: randomUUID(), created_at: new Date().toISOString(), text, ...(resolvedImages.length ? { images: resolvedImages } : {}), ...(attachments.length ? { attachments } : {}), ...(assistants.length ? { assistants } : {}) };
    const queue = loadPersistedThreadQueue(host.options.db, host.options.artifacts, host.options.log, id);
    if (delivery === "interrupt") queue.unshift(pending);
    else queue.push(pending);
    persistThreadQueue(host.options.db, id, queue);
    host.emitQueueState(id, queue);
    host.options.log.info("thread.queue.assistant_busy", { thread_id: id, delivery, queued: queue.length });
    if (delivery === "interrupt") await host.options.onAssistantInterrupt?.(id);
    return { thread, item: userItem, delivery: delivery === "interrupt" ? "interrupt" : "queued" };
  }
  if (active?.running) {
    if (delivery === "interrupt") {
      host.enqueue(active, id, { text, ...(resolvedImages.length ? { images: resolvedImages } : {}), ...(attachments.length ? { attachments } : {}), ...(assistants.length ? { assistants } : {}) }, true);
      await active.adapter.interrupt(active.handle);
      return { thread, item: userItem, delivery: "interrupt" };
    }
    if (delivery === "steer" && resolvedImages.length === 0 && assistants.length === 0) {
      const receipt = await active.adapter.steer(active.handle, text);
      if (receipt.delivery === "native" && receipt.accepted) {
        return { thread, item: userItem, delivery: "steer" };
      }
      host.enqueue(active, id, { text });
      host.options.db.appendThreadItemWithEvent(id, "notice", { kind: "queued", message: `当前引擎不支持原生插话（${receipt.reason ?? "queued"}），已排入下一轮执行。` }, { worker_id: thread.worker_id });
      return { thread, item: userItem, delivery: "queued", ...(receipt.reason ? { reason: receipt.reason } : {}) };
    }
    host.enqueue(active, id, { text, ...(resolvedImages.length ? { images: resolvedImages } : {}), ...(attachments.length ? { attachments } : {}), ...(assistants.length ? { assistants } : {}) });
    return { thread, item: userItem, delivery: "queued" };
  }

  await host.startTurn(thread, { text, ...(resolvedImages.length ? { images: resolvedImages } : {}), ...(attachments.length ? { attachments } : {}), ...(assistants.length ? { assistants } : {}) });
  return { thread: host.requireThread(id), item: userItem, delivery: "native" };
}

export function cancelQueuedOp(host: ThreadQueueHost, id: string, messageId: string): { removed: QueuedMessageSummary | null; queued_messages: QueuedMessageSummary[] } {
  host.requireThread(id);
  const active = host.active.get(id);
  if (host.imageAborts.has(id) || active?.running) {
    const queue = (host.imageAborts.has(id) ? host.imageQueues.get(id) : active?.queue) ?? [];
    const index = queue.findIndex((item) => item.id === messageId);
    let removed: QueuedMessageSummary | null = null;
    if (index >= 0) {
      const [target] = queue.splice(index, 1);
      if (target) removed = { id: target.id, text: target.text, image_count: target.images?.length ?? 0, created_at: target.created_at };
    }
    persistThreadQueue(host.options.db, id, queue);
    host.emitQueueState(id, queue);
    return { removed, queued_messages: queueSummaries(queue) };
  }
  const persisted = host.options.db.listThreadQueue(id);
  const index = persisted.findIndex((item) => item.id === messageId);
  let removed: QueuedMessageSummary | null = null;
  if (index >= 0) {
    const target = persisted[index];
    if (target) removed = { id: target.id, text: target.text, image_count: target.images?.length ?? 0, created_at: target.created_at };
    host.options.db.replaceThreadQueue(id, persisted.filter((item) => item.id !== messageId));
  }
  const queued = queueSummaries(host.options.db.listThreadQueue(id));
  host.emitQueueState(id, host.options.db.listThreadQueue(id));
  return { removed, queued_messages: queued };
}

export async function promoteQueuedOp(host: ThreadQueueHost, id: string, messageId: string): Promise<{ queued_messages: QueuedMessageSummary[] }> {
  host.requireThread(id);
  const active = host.active.get(id);
  if (host.imageAborts.has(id) || active?.running) {
    const queue = (host.imageAborts.has(id) ? host.imageQueues.get(id) : active?.queue) ?? [];
    const index = queue.findIndex((item) => item.id === messageId);
    if (index >= 0) {
      const [target] = queue.splice(index, 1);
      if (target) queue.unshift(target);
      if (host.imageAborts.has(id)) host.imageAborts.get(id)?.abort();
      else if (active?.running) await active.adapter.interrupt(active.handle);
    }
    persistThreadQueue(host.options.db, id, queue);
    host.emitQueueState(id, queue);
    return { queued_messages: queueSummaries(queue) };
  }
  const persisted = host.options.db.listThreadQueue(id);
  const index = persisted.findIndex((item) => item.id === messageId);
  const target = index >= 0 ? persisted[index] : undefined;
  if (!target) return { queued_messages: queueSummaries(persisted) };
  host.options.db.replaceThreadQueue(id, [target, ...persisted.filter((item) => item.id !== messageId)]);
  if (host.options.isAssistantBusy?.(id)) {
    const queue = host.options.db.listThreadQueue(id);
    host.emitQueueState(id, queue);
    return { queued_messages: queueSummaries(queue) };
  }
  const resumed = await resumeQueueOp(host, id);
  return { queued_messages: resumed.queued_messages };
}

export async function resumeQueueOp(host: ThreadQueueHost, id: string): Promise<{ started: boolean; queued_messages: QueuedMessageSummary[] }> {
  await host.startup.wait(id);
  const thread = host.requireThread(id);
  if (thread.status === "ARCHIVED") throw new Error(`Thread is archived: ${id}`);
  const active = host.active.get(id);
  if (active?.running || host.imageAborts.has(id) || ["RUNNING", "WAITING_APPROVAL", "WAITING_INPUT"].includes(thread.status)) {
    throw new Error("当前回合正在执行，请等待完成或停止后再继续队列");
  }
  const queue = loadPersistedThreadQueue(host.options.db, host.options.artifacts, host.options.log, id);
  const first = queue.shift();
  if (!first) return { started: false, queued_messages: [] };
  persistThreadQueue(host.options.db, id, queue);
  host.emitQueueState(id, queue);
  host.options.log.info("thread.queue.resumed", { thread_id: id, remaining: queue.length });
  await host.startTurn(thread, first, queue);
  return { started: true, queued_messages: queueSummaries(queue) };
}

export async function interruptOp(host: ThreadQueueHost, id: string): Promise<void> {
  host.imageAborts.get(id)?.abort();
  await host.options.onFusionInterrupt?.(id);
  await host.options.onAssistantInterrupt?.(id);
  const active = host.active.get(id);
  if (!active?.running) return;
  const workerId = host.options.db.get<ThreadRecord>("thread", id)?.worker_id;
  if (workerId) host.options.approvals.cancelPendingForWorker(workerId, "Turn interrupted");
  await active.adapter.interrupt(active.handle);
}
