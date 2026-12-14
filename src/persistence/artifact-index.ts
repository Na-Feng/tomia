import type { ArtifactRecord } from "../types.js";
import type { SqliteConnection } from "./connection.js";

function rowToArtifact(row: Record<string, unknown>): ArtifactRecord {
  return {
    uri: String(row.uri), sha256: String(row.sha256), type: String(row.type), size: Number(row.size), producer: String(row.producer),
    task_id: row.task_id == null ? undefined : String(row.task_id), round: row.round == null ? undefined : Number(row.round),
    commit_sha: row.commit_sha == null ? undefined : String(row.commit_sha), created_at: String(row.created_at),
  };
}

export class ArtifactIndex {
  constructor(private readonly connection: SqliteConnection) {}

  add(artifact: ArtifactRecord): void {
    this.connection.raw.prepare("INSERT OR IGNORE INTO artifacts VALUES(?,?,?,?,?,?,?,?,?)")
      .run(artifact.uri, artifact.sha256, artifact.type, artifact.size, artifact.producer, artifact.task_id ?? null, artifact.round ?? null, artifact.commit_sha ?? null, artifact.created_at);
  }

  get(uri: string): ArtifactRecord | undefined {
    const row = this.connection.raw.prepare("SELECT * FROM artifacts WHERE uri=?").get(uri) as Record<string, unknown> | undefined;
    return row ? rowToArtifact(row) : undefined;
  }

  list(filter: { task_id?: string; type?: string } = {}): ArtifactRecord[] {
    const clauses: string[] = [];
    const values: string[] = [];
    if (filter.task_id) { clauses.push("task_id=?"); values.push(filter.task_id); }
    if (filter.type) { clauses.push("type=?"); values.push(filter.type); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.connection.raw.prepare(`SELECT * FROM artifacts ${where} ORDER BY created_at DESC`).all(...values) as Array<Record<string, unknown>>;
    return rows.map(rowToArtifact);
  }
}
