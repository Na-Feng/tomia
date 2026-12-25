import type { EventRecord } from "../types.js";
import type { SqliteConnection } from "./connection.js";

function rowToEvent(row: Record<string, unknown>): EventRecord {
  return {
    seq: Number(row.seq),
    ts: String(row.ts),
    type: String(row.type),
    run_id: row.run_id == null ? undefined : String(row.run_id),
    task_id: row.task_id == null ? undefined : String(row.task_id),
    worker_id: row.worker_id == null ? undefined : String(row.worker_id),
    payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
  };
}

export class EventStore {
  constructor(private readonly connection: SqliteConnection) {}

  append(type: string, payload: Record<string, unknown> = {}, refs: { run_id?: string; task_id?: string; worker_id?: string } = {}): number {
    const ts = new Date().toISOString();
    const result = this.connection.raw.prepare("INSERT INTO events(ts,type,run_id,task_id,worker_id,payload) VALUES(?,?,?,?,?,?)")
      .run(ts, type, refs.run_id ?? null, refs.task_id ?? null, refs.worker_id ?? null, JSON.stringify(payload));
    const seq = Number(result.lastInsertRowid);
    this.connection.emit({
      seq, ts, type, payload,
      ...(refs.run_id ? { run_id: refs.run_id } : {}),
      ...(refs.task_id ? { task_id: refs.task_id } : {}),
      ...(refs.worker_id ? { worker_id: refs.worker_id } : {}),
    });
    return seq;
  }

  events(since = 0, limit = 1000): EventRecord[] {
    const rows = this.connection.raw.prepare("SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?").all(since, limit) as Array<Record<string, unknown>>;
    return rows.map(rowToEvent);
  }

  taskEvents(taskId: string, limit = 200): EventRecord[] {
    const rows = this.connection.raw.prepare("SELECT * FROM events WHERE task_id=? ORDER BY seq DESC LIMIT ?").all(taskId, limit) as Array<Record<string, unknown>>;
    return rows.map(rowToEvent).reverse();
  }

  latestSeq(): number {
    const row = this.connection.raw.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM events").get() as { seq: number };
    return Number(row.seq);
  }

  deleteForThread(threadId: string): number {
    const maxSeq = this.latestSeq();
    if (maxSeq <= 0) return 0;
    const res = this.connection.raw
      .prepare("DELETE FROM events WHERE seq < ? AND type LIKE 'thread.%' AND json_extract(payload, '$.thread_id') = ?")
      .run(maxSeq, threadId);
    return Number(res.changes ?? 0);
  }
}
