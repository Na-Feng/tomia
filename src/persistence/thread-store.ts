import type { ThreadItemKind, ThreadItemRecord } from "../types.js";
import type { SqliteConnection } from "./connection.js";

function rowToThreadItem(row: Record<string, unknown>): ThreadItemRecord {
  return {
    seq: Number(row.seq), thread_id: String(row.thread_id), kind: String(row.kind) as ThreadItemKind,
    ...(row.item_key == null ? {} : { item_key: String(row.item_key) }),
    data: JSON.parse(String(row.data)) as Record<string, unknown>, created_at: String(row.created_at),
  };
}

export class ThreadStore {
  constructor(private readonly connection: SqliteConnection) {}

  appendItem(threadId: string, kind: ThreadItemKind, data: Record<string, unknown>, itemKey?: string): ThreadItemRecord {
    const createdAt = new Date().toISOString();
    const result = this.connection.raw.prepare("INSERT INTO thread_items(thread_id,kind,item_key,data,created_at) VALUES(?,?,?,?,?)")
      .run(threadId, kind, itemKey ?? null, JSON.stringify(data), createdAt);
    return { seq: Number(result.lastInsertRowid), thread_id: threadId, kind, ...(itemKey ? { item_key: itemKey } : {}), data, created_at: createdAt };
  }

  upsertItem(threadId: string, itemKey: string, kind: ThreadItemKind, data: Record<string, unknown>): ThreadItemRecord {
    const existing = this.connection.raw.prepare("SELECT seq, created_at FROM thread_items WHERE thread_id=? AND item_key=?").get(threadId, itemKey) as { seq: number; created_at: string } | undefined;
    if (existing) {
      this.connection.raw.prepare("UPDATE thread_items SET kind=?, data=? WHERE seq=?").run(kind, JSON.stringify(data), existing.seq);
      return { seq: Number(existing.seq), thread_id: threadId, kind, item_key: itemKey, data, created_at: String(existing.created_at) };
    }
    return this.appendItem(threadId, kind, data, itemKey);
  }

  list(threadId: string, sinceSeq = 0, limit?: number): ThreadItemRecord[] {
    const rows = limit === undefined
      ? this.connection.raw.prepare("SELECT * FROM thread_items WHERE thread_id=? AND seq>? ORDER BY seq").all(threadId, sinceSeq) as Array<Record<string, unknown>>
      : this.connection.raw.prepare("SELECT * FROM thread_items WHERE thread_id=? AND seq>? ORDER BY seq LIMIT ?").all(threadId, sinceSeq, limit) as Array<Record<string, unknown>>;
    return rows.map(rowToThreadItem);
  }

  getByKey(threadId: string, itemKey: string): ThreadItemRecord | undefined {
    const row = this.connection.raw.prepare("SELECT * FROM thread_items WHERE thread_id=? AND item_key=?").get(threadId, itemKey) as Record<string, unknown> | undefined;
    return row ? rowToThreadItem(row) : undefined;
  }

  delete(threadId: string): void {
    this.connection.raw.prepare("DELETE FROM thread_items WHERE thread_id=?").run(threadId);
  }

  search(query: string, limit = 60): Array<{ thread_id: string; seq: number; kind: string; text: string }> {
    const escaped = query.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const rows = this.connection.raw.prepare("SELECT thread_id, seq, kind, json_extract(data, '$.text') AS text FROM thread_items WHERE kind IN ('user', 'assistant') AND json_extract(data, '$.text') IS NOT NULL AND lower(CAST(json_extract(data, '$.text') AS TEXT)) LIKE ? ESCAPE '\\' ORDER BY seq DESC LIMIT ?")
      .all(`%${escaped}%`, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ thread_id: String(row.thread_id), seq: Number(row.seq), kind: String(row.kind), text: String(row.text ?? "") }));
  }
}
