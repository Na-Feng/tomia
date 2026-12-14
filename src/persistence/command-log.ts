import type { Database } from "../db.js";

export type CommandClaim = { status: "new" } | { status: "done"; result: unknown } | { status: "pending" };

export class CommandLog {
  constructor(private readonly db: Database) {}

  claim(key: string, method: string): CommandClaim {
    return this.db.transaction(() => {
      const existing = this.db.raw.prepare("SELECT result FROM command_dedup WHERE key=?").get(key) as { result: string | null } | undefined;
      if (existing) {
        if (existing.result === null) return { status: "pending" as const };
        return { status: "done" as const, result: JSON.parse(existing.result) as unknown };
      }
      this.db.raw.prepare("INSERT INTO command_dedup(key,method,result,created_at) VALUES(?,?,NULL,?)").run(key, method, new Date().toISOString());
      return { status: "new" as const };
    });
  }

  complete(key: string, result: unknown): void {
    this.db.raw.prepare("UPDATE command_dedup SET result=? WHERE key=?").run(JSON.stringify(result ?? null), key);
  }

  release(key: string): void {
    this.db.raw.prepare("DELETE FROM command_dedup WHERE key=?").run(key);
  }
}
