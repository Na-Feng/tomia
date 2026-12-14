import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { redact } from "./policy.js";

export type LogFields = Record<string, unknown>;

export class Logger {
  private readonly file: string;

  constructor(root: string) {
    mkdirSync(root, { recursive: true });
    this.file = resolve(root, "tomia.jsonl");
  }

  write(level: "info" | "warn" | "error", event: string, fields: LogFields = {}): void {
    const line = redact(JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields }));
    appendFileSync(this.file, `${line}\n`, { mode: 0o600 });
    if (level === "error") process.stderr.write(`${line}\n`);
  }

  info(event: string, fields?: LogFields): void {
    this.write("info", event, fields);
  }

  warn(event: string, fields?: LogFields): void {
    this.write("warn", event, fields);
  }

  error(event: string, fields?: LogFields): void {
    this.write("error", event, fields);
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
