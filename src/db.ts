import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { SqliteConnection, type ListenerErrorHandler } from "./persistence/connection.js";
import { EntityStore } from "./persistence/entity-store.js";
import { EventStore } from "./persistence/event-store.js";
import { ThreadStore } from "./persistence/thread-store.js";
import { QueueStore } from "./persistence/queue-store.js";
import { ArtifactIndex } from "./persistence/artifact-index.js";
import type { ArtifactRecord, ContextAttachment, EventRecord, ImageAttachment, PersistedQueueItem, ThreadItemKind, ThreadItemRecord } from "./types.js";

export class Database {
  readonly raw: DatabaseSync;
  readonly entityStore: EntityStore;
  readonly eventStore: EventStore;
  readonly threadStore: ThreadStore;
  readonly queueStore: QueueStore;
  readonly artifactIndex: ArtifactIndex;
  private readonly connection: SqliteConnection;

  constructor(path: string, options: { onListenerError?: ListenerErrorHandler } = {}) {
    this.connection = new SqliteConnection(path, options);
    this.raw = this.connection.raw;
    this.entityStore = new EntityStore(this.connection);
    this.eventStore = new EventStore(this.connection);
    this.threadStore = new ThreadStore(this.connection);
    this.queueStore = new QueueStore(this.connection);
    this.artifactIndex = new ArtifactIndex(this.connection);
  }

  onEvent(listener: (event: EventRecord) => void): () => void {
    return this.connection.onEvent(listener);
  }

  get<T>(kind: string, id: string): T | undefined {
    return this.entityStore.get<T>(kind, id);
  }

  list<T>(kind: string): T[] {
    return this.entityStore.list<T>(kind);
  }

  put(kind: string, id: string, data: unknown): void {
    this.entityStore.put(kind, id, data);
  }

  delete(kind: string, id: string): void {
    this.entityStore.delete(kind, id);
  }

  append(type: string, payload: Record<string, unknown> = {}, refs: { run_id?: string; task_id?: string; worker_id?: string } = {}): number {
    return this.eventStore.append(type, payload, refs);
  }

  commit(kind: string, id: string, data: unknown, type: string, payload: Record<string, unknown> = {}, refs: { run_id?: string; task_id?: string; worker_id?: string } = {}): number {
    return this.connection.transaction(() => {
      this.entityStore.put(kind, id, data);
      return this.eventStore.append(type, payload, refs);
    });
  }

  transaction<T>(operation: () => T): T {
    return this.connection.transaction(operation);
  }

  events(since = 0, limit = 1000): EventRecord[] {
    return this.eventStore.events(since, limit);
  }

  taskEvents(taskId: string, limit = 200): EventRecord[] {
    return this.eventStore.taskEvents(taskId, limit);
  }

  latestSeq(): number {
    return this.eventStore.latestSeq();
  }

  setDependency(taskId: string, dependsOn: string): void {
    this.entityStore.setDependency(taskId, dependsOn);
  }

  addArtifact(artifact: ArtifactRecord): void {
    this.artifactIndex.add(artifact);
  }

  artifact(uri: string): ArtifactRecord | undefined {
    return this.artifactIndex.get(uri);
  }

  listArtifacts(filter: { task_id?: string; type?: string } = {}): ArtifactRecord[] {
    return this.artifactIndex.list(filter);
  }

  appendThreadItem(threadId: string, kind: ThreadItemKind, data: Record<string, unknown>, itemKey?: string): ThreadItemRecord {
    return this.threadStore.appendItem(threadId, kind, data, itemKey);
  }

  upsertThreadItem(threadId: string, itemKey: string, kind: ThreadItemKind, data: Record<string, unknown>): ThreadItemRecord {
    return this.threadStore.upsertItem(threadId, itemKey, kind, data);
  }

  appendThreadItemWithEvent(threadId: string, kind: ThreadItemKind, data: Record<string, unknown>, refs: { run_id?: string; task_id?: string; worker_id?: string } = {}, itemKey?: string): ThreadItemRecord {
    return this.connection.transaction(() => {
      const item = this.threadStore.appendItem(threadId, kind, data, itemKey);
      this.eventStore.append("thread.item", { thread_id: threadId, item }, refs);
      return item;
    });
  }

  upsertThreadItemWithEvent(threadId: string, itemKey: string, kind: ThreadItemKind, data: Record<string, unknown>, refs: { run_id?: string; task_id?: string; worker_id?: string } = {}): ThreadItemRecord {
    return this.connection.transaction(() => {
      const item = this.threadStore.upsertItem(threadId, itemKey, kind, data);
      this.eventStore.append("thread.item", { thread_id: threadId, item }, refs);
      return item;
    });
  }

  listThreadItems(threadId: string, sinceSeq = 0, limit?: number): ThreadItemRecord[] {
    return this.threadStore.list(threadId, sinceSeq, limit);
  }

  getThreadItemByKey(threadId: string, itemKey: string): ThreadItemRecord | undefined {
    return this.threadStore.getByKey(threadId, itemKey);
  }

  listThreadQueue(threadId: string): PersistedQueueItem[] {
    return this.queueStore.list(threadId);
  }

  listQueuedThreadIds(): string[] {
    return this.queueStore.listQueuedThreadIds();
  }

  replaceThreadQueue(threadId: string, items: Array<{ id: string; text: string; images?: ImageAttachment[]; attachments?: ContextAttachment[]; assistants?: string[]; created_at: string }>): void {
    this.queueStore.replace(threadId, items);
  }

  clearThreadQueue(threadId: string): void {
    this.queueStore.clear(threadId);
  }

  deleteThreadItems(threadId: string): void {
    this.threadStore.delete(threadId);
  }

  searchThreadItems(query: string, limit = 60): Array<{ thread_id: string; seq: number; kind: string; text: string }> {
    return this.threadStore.search(query, limit);
  }

  schemaVersion(): number {
    return this.connection.schemaVersion();
  }

  close(): void {
    this.connection.close();
  }
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
