import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir, release } from "node:os";
import { resolve } from "node:path";
import { deflateRawSync } from "node:zlib";
import { redactDesktopDiagnosticText } from "./desktop-log.js";
import type { ConnectionKind, DesktopExportDiagnosticsInput } from "./types.js";

export interface ZipEntry {
  name: string;
  content: string | Buffer;
}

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
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | (Math.floor(now.getSeconds() / 2) & 0x1f);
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

export function readRedactedTail(filePath: string, maxBytes = 1_500_000, homeDir = homedir()): { content: string; truncated: boolean } {
  const stat = statSync(filePath);
  if (stat.size <= 0) return { content: "", truncated: false };
  const truncated = stat.size > maxBytes;
  const readSize = truncated ? maxBytes : stat.size;
  const buffer = Buffer.alloc(readSize);
  const fd = openSync(filePath, "r");
  try {
    readSync(fd, buffer, 0, readSize, stat.size - readSize);
  } finally {
    closeSync(fd);
  }
  let text = buffer.toString("utf8");
  if (truncated) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline >= 0) text = text.slice(firstNewline + 1);
  }
  return { content: redactDesktopDiagnosticText(text, homeDir), truncated };
}

export function collectDesktopDiagnosticFiles(options: {
  desktopLogsDir: string;
  localDaemonDataDir?: string;
  appVersion: string;
  isPackaged: boolean;
  connectionKind?: ConnectionKind;
  daemonState?: string;
  daemonBundleFiles?: Array<{ name: string; content: string }>;
  clientErrors?: DesktopExportDiagnosticsInput["clientErrors"];
  homeDir?: string;
  now?: Date;
}): { filename: string; files: ZipEntry[] } {
  const now = options.now ?? new Date();
  const homeDir = options.homeDir ?? homedir();
  const generatedAt = now.toISOString();
  const stamp = generatedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
  const files: ZipEntry[] = [];

  const desktopMeta = {
    generated_at: generatedAt,
    app_version: options.appVersion,
    packaged: options.isPackaged,
    platform: process.platform,
    arch: process.arch,
    os_release: release(),
    electron_version: process.versions.electron ?? "",
    node_version: process.versions.node ?? process.version,
    connection_kind: options.connectionKind ?? "local",
    daemon_state: options.daemonState ?? "unknown",
  };
  files.push({ name: "desktop-meta.json", content: `${JSON.stringify(desktopMeta, null, 2)}\n` });

  const desktopLog = resolve(options.desktopLogsDir, "desktop.jsonl");
  if (existsSync(desktopLog)) {
    files.push({ name: "desktop.jsonl", content: readRedactedTail(desktopLog, 1_500_000, homeDir).content });
  }
  if (existsSync(options.desktopLogsDir)) {
    const rotated = readdirSync(options.desktopLogsDir)
      .filter((name) => /^desktop-\d{4}-\d{2}-\d{2}.*\.jsonl$/.test(name))
      .map((name) => ({ name, mtimeMs: statSync(resolve(options.desktopLogsDir, name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    if (rotated) {
      files.push({ name: rotated.name, content: readRedactedTail(resolve(options.desktopLogsDir, rotated.name), 512_000, homeDir).content });
    }
  }

  if (options.daemonBundleFiles && options.daemonBundleFiles.length > 0) {
    for (const item of options.daemonBundleFiles) {
      const safeName = item.name.replace(/^[/\\]+/, "").replace(/\.\./g, "_");
      files.push({ name: safeName, content: redactDesktopDiagnosticText(item.content, homeDir) });
    }
  } else if (options.localDaemonDataDir) {
    const localTomiaLog = resolve(options.localDaemonDataDir, "logs", "tomia.jsonl");
    if (existsSync(localTomiaLog)) {
      files.push({ name: "daemon-tomia.jsonl", content: readRedactedTail(localTomiaLog, 1_500_000, homeDir).content });
    }
    const localStdoutLog = resolve(options.localDaemonDataDir, "daemon.log");
    if (existsSync(localStdoutLog)) {
      files.push({ name: "daemon-stdout.log", content: readRedactedTail(localStdoutLog, 512_000, homeDir).content });
    }
  }

  if (options.clientErrors && options.clientErrors.length > 0) {
    const scrubbed = redactDesktopDiagnosticText(`${JSON.stringify(options.clientErrors.slice(0, 50), null, 2)}\n`, homeDir);
    files.push({ name: "renderer-errors.json", content: scrubbed });
  }

  return { filename: `tomia-diagnostics-${stamp}.zip`, files };
}

export function buildDesktopFeedbackUrl(options: {
  repoUrl: string;
  appVersion: string;
  platform?: string;
  arch?: string;
  osRelease?: string;
  electronVersion?: string;
  nodeVersion?: string;
  connectionKind?: ConnectionKind;
  errorTitle?: string;
  errorSummary?: string;
}): string {
  const title = options.errorTitle ? `[Bug] ${options.errorTitle.slice(0, 80)}` : "[Bug] ";
  const lines = [
    "### 问题描述",
    options.errorSummary ? `> ${redactDesktopDiagnosticText(options.errorSummary).slice(0, 400)}` : "请描述遇到的问题与复现步骤：",
    "",
    "### 环境信息",
    `- Tomia 版本：v${options.appVersion}`,
    `- 操作系统：${options.platform ?? process.platform} (${options.arch ?? process.arch}, ${options.osRelease ?? release()})`,
    `- 运行时：Electron ${options.electronVersion ?? process.versions.electron ?? "n/a"} / Node ${options.nodeVersion ?? process.versions.node}`,
    `- 连接模式：${options.connectionKind ?? "local"}`,
    "",
    "### 诊断包",
    "（请在「设置 → 日志与诊断」或菜单栏「帮助 → 导出诊断包…」生成 `.zip` 后拖拽到此处；诊断包已自动脱敏密钥与本机路径，不含对话正文。）",
  ];
  const params = new URLSearchParams({ title, body: lines.join("\n") });
  return `${options.repoUrl.replace(/\/$/, "")}/issues/new?${params.toString()}`;
}

export class RendererErrorLimiter {
  private readonly timestamps: number[] = [];
  private readonly recent = new Map<string, number>();

  constructor(private readonly maxPerWindow = 20, private readonly windowMs = 10_000, private readonly dedupeMs = 5_000) {}

  allow(signature: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0]! < cutoff) this.timestamps.shift();
    for (const [key, at] of this.recent) if (now - at > this.dedupeMs) this.recent.delete(key);
    const prev = this.recent.get(signature);
    if (prev !== undefined && now - prev < this.dedupeMs) return false;
    if (this.timestamps.length >= this.maxPerWindow) return false;
    this.timestamps.push(now);
    this.recent.set(signature, now);
    return true;
  }
}
