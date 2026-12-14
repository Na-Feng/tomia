import type { SqliteConnection } from "./connection.js";

export class EntityStore {
  constructor(private readonly connection: SqliteConnection) {}

  get<T>(kind: string, id: string): T | undefined {
    const row = this.connection.raw.prepare("SELECT data FROM entities WHERE kind=? AND id=?").get(kind, id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as T : undefined;
  }

  list<T>(kind: string): T[] {
    const rows = this.connection.raw.prepare("SELECT data FROM entities WHERE kind=? ORDER BY updated_at,id").all(kind) as Array<{ data: string }>;
    return rows.map((row) => JSON.parse(row.data) as T);
  }

  put(kind: string, id: string, data: unknown): void {
    this.connection.raw.prepare("INSERT INTO entities(kind,id,data,updated_at) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at")
      .run(kind, id, JSON.stringify(data), new Date().toISOString());
  }

  delete(kind: string, id: string): void {
    this.connection.raw.prepare("DELETE FROM entities WHERE kind=? AND id=?").run(kind, id);
  }

  setDependency(taskId: string, dependsOn: string): void {
    this.connection.raw.prepare("INSERT OR IGNORE INTO task_deps(task_id,depends_on) VALUES(?,?)").run(taskId, dependsOn);
  }

  dependencies(taskId: string): string[] {
    const rows = this.connection.raw.prepare("SELECT depends_on FROM task_deps WHERE task_id=?").all(taskId) as Array<{ depends_on: string }>;
    return rows.map((row) => row.depends_on);
  }
}
