import { randomUUID } from "node:crypto";
import type { Database } from "./db.js";
import { hashToken } from "./db.js";

export interface QueueMessage {
  id: string;
  worker_id: string;
  source: string;
  body: string;
  delivery: "queue" | "steer" | "interrupt";
  state: "queued" | "delivering" | "delivered" | "consumed" | "uncertain" | "withdrawn";
  position: number;
  version: number;
  token_hash: string;
  created_at: string;
}

export type Delivery = QueueMessage["delivery"];

export class MessageQueue {
  constructor(private readonly db: Database, private readonly log: (event: string, fields?: Record<string, unknown>) => void) {}

  enqueue(workerId: string, body: string, source: string, delivery: Delivery = "queue", token = randomUUID()): QueueMessage {
    return this.db.transaction(() => {
      const messages = this.list(workerId).filter((message) => !["consumed", "withdrawn"].includes(message.state));
      const nextPosition = messages.reduce((max, message) => Math.max(max, message.position), -1) + 1;
      const message: QueueMessage = {
        id: randomUUID(), worker_id: workerId, source, body, delivery,
        state: "queued", position: delivery === "interrupt" || delivery === "steer" ? -1 : nextPosition,
        version: 0, token_hash: hashToken(token), created_at: new Date().toISOString(),
      };
      this.save(message);
      this.db.append("message.enqueued", { message_id: message.id, worker_id: workerId, delivery }, { worker_id: workerId });
      this.log("message.enqueued", { message_id: message.id, worker_id: workerId, delivery });
      return message;
    });
  }

  list(workerId: string): QueueMessage[] {
    return this.db.list<QueueMessage>("message").filter((message) => message.worker_id === workerId).sort((a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at));
  }

  next(workerId: string): QueueMessage | undefined {
    const message = this.list(workerId).find((item) => item.state === "queued");
    if (!message) return undefined;
    this.save({ ...message, state: "delivering", version: message.version + 1 });
    this.db.append("message.delivering", { message_id: message.id }, { worker_id: workerId });
    return { ...message, state: "delivering", version: message.version + 1 };
  }

  accepted(messageId: string): void {
    const message = this.require(messageId);
    this.save({ ...message, state: "delivered", version: message.version + 1 });
    this.db.append("message.delivered", { message_id: messageId }, { worker_id: message.worker_id });
  }

  consumed(messageId: string): void {
    const message = this.require(messageId);
    this.save({ ...message, state: "consumed", version: message.version + 1 });
    this.db.append("message.consumed", { message_id: messageId }, { worker_id: message.worker_id });
  }

  consumeDelivered(workerId: string): void {
    for (const message of this.list(workerId).filter((item) => item.state === "delivered")) this.consumed(message.id);
  }

  resolveUncertain(messageId: string, action: "retry" | "drop"): QueueMessage {
    return this.db.transaction(() => {
      const message = this.require(messageId);
      if (message.state !== "uncertain") throw new Error(`Message is not uncertain: ${messageId}`);
      const updated = { ...message, state: action === "retry" ? "queued" as const : "withdrawn" as const, position: action === "retry" ? -1 : message.position, version: message.version + 1 };
      this.save(updated);
      this.db.append(action === "retry" ? "message.retry" : "message.dropped", { message_id: messageId }, { worker_id: message.worker_id });
      return updated;
    });
  }

  uncertain(messageId: string): void {
    const message = this.require(messageId);
    this.save({ ...message, state: "uncertain", version: message.version + 1 });
    this.db.append("message.uncertain", { message_id: messageId }, { worker_id: message.worker_id });
    this.log("message.uncertain", { message_id: messageId, worker_id: message.worker_id });
  }

  update(messageId: string, expectedVersion: number, body: string): QueueMessage {
    return this.db.transaction(() => {
      const message = this.require(messageId);
      if (message.version !== expectedVersion) throw new Error(`Queue version conflict for ${messageId}`);
      if (message.state !== "queued") throw new Error(`Only queued messages can be updated: ${messageId}`);
      const updated = { ...message, body, version: message.version + 1 };
      this.save(updated);
      return updated;
    });
  }

  cancel(messageId: string): QueueMessage {
    return this.db.transaction(() => {
      const message = this.require(messageId);
      if (["delivering", "uncertain"].includes(message.state)) throw new Error(`Message ${messageId} is already in delivery`);
      const updated = { ...message, state: "withdrawn" as const, version: message.version + 1 };
      this.save(updated);
      this.db.append("message.withdrawn", { message_id: messageId }, { worker_id: message.worker_id });
      return updated;
    });
  }

  move(messageId: string, position: number): void {
    this.db.transaction(() => {
      const message = this.require(messageId);
      if (message.state !== "queued") throw new Error(`Only queued messages can be moved: ${messageId}`);
      const messages = this.list(message.worker_id).filter((item) => item.state === "queued" && item.id !== messageId);
      messages.splice(Math.max(0, Math.min(position, messages.length)), 0, message);
      messages.forEach((item, index) => this.save({ ...item, position: index, version: item.version + 1 }));
    });
  }

  merge(workerId: string, messageIds: string[]): QueueMessage {
    return this.db.transaction(() => {
      const messages = this.list(workerId).filter((message) => message.state === "queued");
      const selected = messageIds.map((id) => messages.find((message) => message.id === id));
      if (selected.some((message) => !message)) throw new Error("Merge contains an unknown or non-queued message");
      const ordered = selected.filter((message): message is QueueMessage => Boolean(message));
      const indexes = ordered.map((message) => messages.indexOf(message)).sort((a, b) => a - b);
      if (indexes.some((index, i) => i > 0 && index !== (indexes[i - 1] ?? -2) + 1)) throw new Error("Merge requires consecutive messages");
      if (new Set(ordered.map((message) => message.source)).size !== 1) throw new Error("Merge requires one source");
      const first = ordered[0];
      if (!first) throw new Error("Merge needs at least one message");
      const body = ordered.map((message) => message.body).join("\n\n");
      for (const message of ordered) if (message.id !== first.id) this.save({ ...message, state: "withdrawn", version: message.version + 1 });
      const merged = { ...first, body, version: first.version + 1 };
      this.save(merged);
      this.db.append("message.merged", { message_ids: messageIds, message_id: merged.id }, { worker_id: workerId });
      return merged;
    });
  }

  hasUncertain(workerId: string): boolean {
    return this.list(workerId).some((message) => message.state === "uncertain");
  }

  private require(id: string): QueueMessage {
    const message = this.db.get<QueueMessage>("message", id);
    if (!message) throw new Error(`Message not found: ${id}`);
    return message;
  }

  private save(message: QueueMessage): void {
    this.db.put("message", message.id, message);
  }
}
