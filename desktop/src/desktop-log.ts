import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";

export interface DesktopLogOptions {
  maxBytes?: number;
  maxFiles?: number;
  retentionDays?: number;
  now?: Date;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_FILES = 14;
const DEFAULT_RETENTION_DAYS = 14;
const ROTATED_DESKTOP_LOG_RE = /^desktop-\d{4}-\d{2}-\d{2}.*\.jsonl$/;

export function redactDesktopSecrets(text: string): string {
  let output = text;
  output = output.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]");
  output = output.replace(/(Authorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/-]+/gi, "$1[REDACTED]");
  output = output.replace(/(x-tomia-token\s*[:=]\s*["']?)[^\s,"'&]+/gi, "$1[REDACTED]");
  output = output.replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s,"'&]{8,}/gi, "$1[REDACTED]");
  return output;
}

export function redactDesktopDiagnosticText(text: string, homeDir = homedir()): string {
  let output = redactDesktopSecrets(text);
  if (homeDir && homeDir.length >= 4) {
    const variants = new Set([homeDir, homeDir.replace(/\\/g, "/"), homeDir.replace(/\\/g, "\\\\")]);
    for (const variant of variants) {
      if (variant.length >= 4) output = output.split(variant).join("~");
    }
  }
  return output;
}

export function serializeDesktopLogEntry(event: string, fields: Record<string, unknown> = {}, now = new Date()): string {
  return `${redactDesktopSecrets(JSON.stringify({ ts: now.toISOString(), event, ...fields }))}\n`;
}

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function rotationStamp(date: Date): string {
  return date.toISOString().slice(11, 19).replace(/:/g, "");
}

function rotateDesktopLogIfNeeded(file: string, incomingBytes: number, options: DesktopLogOptions): void {
  if (!existsSync(file)) return;
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
  const retentionDays = Math.max(1, options.retentionDays ?? DEFAULT_RETENTION_DAYS);
  const now = options.now ?? new Date();
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(file);
  } catch {
    return;
  }
  if (stat.size <= 0) return;
  const fileDay = utcDayKey(stat.mtime);
  const today = utcDayKey(now);
  if (stat.size + incomingBytes <= maxBytes && fileDay === today) return;

  const dir = dirname(file);
  const stem = basename(file, ".jsonl");
  const baseName = `${stem}-${fileDay}-${rotationStamp(now)}`;
  let target = resolve(dir, `${baseName}.jsonl`);
  for (let seq = 1; existsSync(target); seq += 1) target = resolve(dir, `${baseName}-${seq}.jsonl`);
  try {
    renameSync(file, target);
  } catch {
    return;
  }
  try {
    const cutoff = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
    const entries = readdirSync(dir)
      .filter((name) => ROTATED_DESKTOP_LOG_RE.test(name))
      .map((name) => {
        const fullPath = resolve(dir, name);
        return { fullPath, mtimeMs: statSync(fullPath).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (i >= maxFiles || entry.mtimeMs < cutoff) rmSync(entry.fullPath, { force: true });
    }
  } catch { /* best-effort rotation cleanup */ }
}

export function appendDesktopLog(file: string, event: string, fields: Record<string, unknown> = {}, options: DesktopLogOptions = {}): void {
  mkdirSync(dirname(file), { recursive: true });
  const line = serializeDesktopLogEntry(event, fields, options.now ?? new Date());
  rotateDesktopLogIfNeeded(file, Buffer.byteLength(line, "utf8"), options);
  appendFileSync(file, line, { encoding: "utf8", mode: 0o600 });
}
