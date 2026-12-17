import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { redact } from "./policy.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

export interface LoggerOptions {
  level?: LogLevel;
  maxBytes?: number;
  maxFiles?: number;
  retentionDays?: number;
  now?: () => Date;
}

const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILES = 14;
const DEFAULT_RETENTION_DAYS = 14;
const ROTATED_LOG_RE = /^tomia-\d{4}-\d{2}-\d{2}.*\.jsonl$/;

export function parseLogLevel(value: unknown, fallback: LogLevel = "info"): LogLevel {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  return normalized === "debug" || normalized === "info" || normalized === "warn" || normalized === "error" ? normalized : fallback;
}

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function rotationStamp(date: Date): string {
  return date.toISOString().slice(11, 19).replace(/:/g, "");
}

export class Logger {
  private readonly dir: string;
  private readonly file: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly retentionDays: number;
  private readonly now: () => Date;
  private level: LogLevel;

  constructor(root: string, options: LoggerOptions = {}) {
    this.dir = resolve(root);
    mkdirSync(this.dir, { recursive: true });
    this.file = resolve(this.dir, "tomia.jsonl");
    this.level = options.level ?? parseLogLevel(process.env.TOMIA_LOG_LEVEL, "info");
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
    this.retentionDays = Math.max(1, options.retentionDays ?? DEFAULT_RETENTION_DAYS);
    this.now = options.now ?? (() => new Date());
  }

  getLevel(): LogLevel {
    return this.level;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  logDir(): string {
    return this.dir;
  }

  filePath(): string {
    return this.file;
  }

  write(level: LogLevel, event: string, fields: LogFields = {}): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.level]) return;
    const now = this.now();
    const line = redact(JSON.stringify({ ts: now.toISOString(), level, event, ...fields }));
    const payload = `${line}\n`;
    this.rotateIfNeeded(Buffer.byteLength(payload, "utf8"), now);
    appendFileSync(this.file, payload, { mode: 0o600 });
    if (level === "error") process.stderr.write(payload);
  }

  debug(event: string, fields?: LogFields): void {
    this.write("debug", event, fields);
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

  private rotateIfNeeded(incomingBytes: number, now: Date): void {
    if (!existsSync(this.file)) return;
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(this.file);
    } catch {
      return;
    }
    if (stat.size <= 0) return;
    const fileDay = utcDayKey(stat.mtime);
    const today = utcDayKey(now);
    if (stat.size + incomingBytes <= this.maxBytes && fileDay === today) return;
    const baseName = `tomia-${fileDay}-${rotationStamp(now)}`;
    let target = resolve(this.dir, `${baseName}.jsonl`);
    for (let seq = 1; existsSync(target); seq += 1) {
      target = resolve(this.dir, `${baseName}-${seq}.jsonl`);
    }
    try {
      renameSync(this.file, target);
    } catch {
      return;
    }
    this.pruneRotated(now);
  }

  private pruneRotated(now: Date): void {
    try {
      const cutoff = now.getTime() - this.retentionDays * 24 * 60 * 60 * 1000;
      const entries = readdirSync(this.dir)
        .filter((name) => ROTATED_LOG_RE.test(name))
        .map((name) => {
          const fullPath = resolve(this.dir, name);
          const stat = statSync(fullPath);
          return { fullPath, mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (i >= this.maxFiles || entry.mtimeMs < cutoff) rmSync(entry.fullPath, { force: true });
      }
    } catch { /* best-effort rotation cleanup */ }
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
