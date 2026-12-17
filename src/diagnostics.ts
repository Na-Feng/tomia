import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir, release } from "node:os";
import { resolve } from "node:path";
import { deflateRawSync } from "node:zlib";
import { parseLogLevel, type LogLevel } from "./log.js";
import { redactDiagnosticText } from "./policy.js";

export interface LogFileSummary {
  name: string;
  size: number;
  mtime: string;
}

export interface DiagnosticLogEntry {
  ts: string;
  level: LogLevel;
  event: string;
  fields: Record<string, unknown>;
}

export interface DiagnosticFileEntry {
  name: string;
  content: string;
  truncated: boolean;
}

export interface ZipEntry {
  name: string;
  content: string | Buffer;
}

const LOG_FILE_NAME_RE = /^tomia(?:-[0-9A-Za-z._-]+)?\.jsonl$/;
const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const DEFAULT_TAIL_BYTES = 1_500_000;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC32_TABLE[(crc ^ buffer[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function createZipArchive(entries: ZipEntry[], now = new Date()): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((Math.floor(now.getSeconds() / 2)) & 0x1f);
  const dosDate = ((Math.max(1980, now.getFullYear()) - 1980) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    const compressed = deflateRawSync(raw);
    const checksum = crc32(raw);

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, end]);
}

export function isAllowedLogFileName(name: string): boolean {
  return name === "daemon.log" || LOG_FILE_NAME_RE.test(name);
}

export function listLogFiles(logsDir: string, runtimeDir?: string): LogFileSummary[] {
  const results: LogFileSummary[] = [];
  if (existsSync(logsDir)) {
    for (const name of readdirSync(logsDir)) {
      if (!LOG_FILE_NAME_RE.test(name)) continue;
      try {
        const stat = statSync(resolve(logsDir, name));
        if (stat.isFile()) results.push({ name, size: stat.size, mtime: stat.mtime.toISOString() });
      } catch { /* ignore unreadable file */ }
    }
  }
  if (runtimeDir) {
    const daemonLog = resolve(runtimeDir, "daemon.log");
    if (existsSync(daemonLog)) {
      try {
        const stat = statSync(daemonLog);
        if (stat.isFile()) results.push({ name: "daemon.log", size: stat.size, mtime: stat.mtime.toISOString() });
      } catch { /* ignore */ }
    }
  }
  return results.sort((a, b) => {
    if (a.name === "tomia.jsonl") return -1;
    if (b.name === "tomia.jsonl") return 1;
    return b.mtime.localeCompare(a.mtime);
  });
}

export function readRedactedFileTail(filePath: string, maxBytes = DEFAULT_TAIL_BYTES, homeDir = homedir()): { content: string; size: number; truncated: boolean } {
  const stat = statSync(filePath);
  const size = stat.size;
  if (size <= 0) return { content: "", size: 0, truncated: false };
  const truncated = size > maxBytes;
  const readSize = truncated ? maxBytes : size;
  const startOffset = size - readSize;
  const buffer = Buffer.alloc(readSize);
  const fd = openSync(filePath, "r");
  try {
    readSync(fd, buffer, 0, readSize, startOffset);
  } finally {
    closeSync(fd);
  }
  let text = buffer.toString("utf8");
  if (truncated) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline >= 0) text = text.slice(firstNewline + 1);
  }
  return { content: redactDiagnosticText(text, homeDir), size, truncated };
}

export function resolveLogFilePath(logsDir: string, fileName: string, runtimeDir?: string): string {
  if (!isAllowedLogFileName(fileName)) throw new Error(`Invalid log file name: ${fileName}`);
  const filePath = fileName === "daemon.log"
    ? (runtimeDir ? resolve(runtimeDir, "daemon.log") : "")
    : resolve(logsDir, fileName);
  if (!filePath || !existsSync(filePath)) throw new Error(`Log file not found: ${fileName}`);
  return filePath;
}

export function readRecentLogEntries(logsDir: string, options: {
  runtimeDir?: string;
  level?: LogLevel | "all";
  query?: string;
  limit?: number;
  maxBytes?: number;
  homeDir?: string;
} = {}): {
  entries: DiagnosticLogEntry[];
  total_matched: number;
  truncated: boolean;
  files: LogFileSummary[];
  log_dir: string;
} {
  const limit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 200)));
  const maxBytes = Math.max(4096, options.maxBytes ?? 2 * 1024 * 1024);
  const minLevel = options.level && options.level !== "all" ? LEVEL_RANK[options.level] : -1;
  const needle = (options.query ?? "").trim().toLowerCase();
  const homeDir = options.homeDir ?? homedir();
  const files = listLogFiles(logsDir, options.runtimeDir);
  const jsonlFiles = files.filter((item) => item.name.endsWith(".jsonl"));

  const matched: DiagnosticLogEntry[] = [];
  let remainingBytes = maxBytes;
  let truncated = false;

  for (const file of jsonlFiles) {
    if (remainingBytes <= 0) { truncated = true; break; }
    const filePath = resolve(logsDir, file.name);
    let tail: { content: string; size: number; truncated: boolean };
    try {
      tail = readRedactedFileTail(filePath, remainingBytes, homeDir);
    } catch {
      continue;
    }
    remainingBytes -= Math.min(remainingBytes, tail.size);
    if (tail.truncated) truncated = true;
    const lines = tail.content.split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let parsed: Record<string, unknown>;
      try {
        const value = JSON.parse(line);
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        parsed = value as Record<string, unknown>;
      } catch {
        continue;
      }
      const level = parseLogLevel(parsed.level, "info");
      if (minLevel >= 0 && LEVEL_RANK[level] < minLevel) continue;
      if (needle && !line.toLowerCase().includes(needle)) continue;
      const { ts, level: _lvl, event, ...fields } = parsed;
      matched.push({
        ts: typeof ts === "string" ? ts : "",
        level,
        event: typeof event === "string" ? event : "unknown",
        fields,
      });
    }
  }

  return {
    entries: matched.slice(0, limit),
    total_matched: matched.length,
    truncated: truncated || matched.length > limit,
    files,
    log_dir: redactDiagnosticText(logsDir, homeDir),
  };
}

export function buildDaemonDiagnosticFiles(options: {
  logsDir: string;
  runtimeDir: string;
  version: string;
  buildId: string;
  logLevel: LogLevel;
  doctor?: Record<string, unknown>;
  homeDir?: string;
  now?: Date;
}): { filename: string; generated_at: string; files: DiagnosticFileEntry[] } {
  const now = options.now ?? new Date();
  const homeDir = options.homeDir ?? homedir();
  const generatedAt = now.toISOString();
  const stamp = generatedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
  const files: DiagnosticFileEntry[] = [];

  const meta = {
    generated_at: generatedAt,
    tomia_version: options.version,
    daemon_build_id: options.buildId,
    platform: process.platform,
    arch: process.arch,
    os_release: release(),
    node_version: process.version,
    uptime_sec: Math.round(process.uptime()),
    log_level: options.logLevel,
  };
  files.push({ name: "daemon-meta.json", content: `${JSON.stringify(meta, null, 2)}\n`, truncated: false });

  if (options.doctor) {
    const doctorText = redactDiagnosticText(`${JSON.stringify(options.doctor, null, 2)}\n`, homeDir);
    files.push({ name: "doctor.json", content: doctorText, truncated: false });
  }

  const allFiles = listLogFiles(options.logsDir, options.runtimeDir);
  const currentLog = allFiles.find((item) => item.name === "tomia.jsonl");
  if (currentLog) {
    const tail = readRedactedFileTail(resolve(options.logsDir, currentLog.name), 1_500_000, homeDir);
    files.push({ name: "daemon-tomia.jsonl", content: tail.content, truncated: tail.truncated });
  }

  const prevLog = allFiles.find((item) => item.name !== "tomia.jsonl" && item.name.endsWith(".jsonl"));
  if (prevLog) {
    const tail = readRedactedFileTail(resolve(options.logsDir, prevLog.name), 512_000, homeDir);
    files.push({ name: `daemon-${prevLog.name}`, content: tail.content, truncated: tail.truncated });
  }

  const stdoutLog = allFiles.find((item) => item.name === "daemon.log");
  if (stdoutLog) {
    const tail = readRedactedFileTail(resolve(options.runtimeDir, "daemon.log"), 512_000, homeDir);
    files.push({ name: "daemon-stdout.log", content: tail.content, truncated: tail.truncated });
  }

  return { filename: `tomia-diagnostics-${stamp}.zip`, generated_at: generatedAt, files };
}

export class ClientErrorRateLimiter {
  private readonly timestamps: number[] = [];
  private readonly recentSignatures = new Map<string, number>();

  constructor(private readonly maxPerWindow = 20, private readonly windowMs = 10_000, private readonly dedupeMs = 5_000) {}

  allow(signature: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0]! < cutoff) this.timestamps.shift();
    for (const [key, seenAt] of this.recentSignatures) {
      if (now - seenAt > this.dedupeMs) this.recentSignatures.delete(key);
    }
    const lastSeen = this.recentSignatures.get(signature);
    if (lastSeen !== undefined && now - lastSeen < this.dedupeMs) return false;
    if (this.timestamps.length >= this.maxPerWindow) return false;
    this.timestamps.push(now);
    this.recentSignatures.set(signature, now);
    return true;
  }
}
