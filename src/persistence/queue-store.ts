import type { ContextAttachment, ImageAttachment, PersistedQueueItem } from "../types.js";
import type { SqliteConnection } from "./connection.js";

export class QueueStore {
  constructor(private readonly connection: SqliteConnection) {}

  list(threadId: string): PersistedQueueItem[] {
    const rows = this.connection.raw.prepare("SELECT * FROM thread_queue WHERE thread_id=? ORDER BY position ASC").all(threadId) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const payload = JSON.parse(String(row.payload)) as { text: string; images?: ImageAttachment[]; attachments?: ContextAttachment[]; assistants?: string[]; created_at: string };
      return {
        id: String(row.id), thread_id: String(row.thread_id), position: Number(row.position), text: payload.text,
        ...(payload.images?.length ? { images: payload.images } : {}),
        ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
        ...(payload.assistants?.length ? { assistants: payload.assistants } : {}),
        created_at: payload.created_at ?? String(row.created_at),
      };
    });
  }

  listQueuedThreadIds(): string[] {
    const rows = this.connection.raw.prepare("SELECT DISTINCT thread_id FROM thread_queue ORDER BY thread_id").all() as Array<{ thread_id: string }>;
    return rows.map((row) => row.thread_id);
  }

  replace(threadId: string, items: Array<{ id: string; text: string; images?: ImageAttachment[]; attachments?: ContextAttachment[]; assistants?: string[]; created_at: string }>): void {
    this.connection.transaction(() => {
      this.connection.raw.prepare("DELETE FROM thread_queue WHERE thread_id=?").run(threadId);
      const insert = this.connection.raw.prepare("INSERT INTO thread_queue(id,thread_id,position,payload,created_at) VALUES(?,?,?,?,?)");
      items.forEach((item, position) => {
        insert.run(item.id, threadId, position, JSON.stringify({
          text: item.text,
          ...(item.images?.length ? { images: item.images } : {}),
          ...(item.attachments?.length ? { attachments: item.attachments } : {}),
          ...(item.assistants?.length ? { assistants: item.assistants } : {}),
          created_at: item.created_at,
        }), item.created_at);
      });
    });
  }

  clear(threadId: string): void {
    this.connection.raw.prepare("DELETE FROM thread_queue WHERE thread_id=?").run(threadId);
  }
}
