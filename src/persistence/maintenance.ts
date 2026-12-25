import { existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { mimeExtension } from "../artifacts.js";
import type { Database } from "../db.js";
import type { Logger } from "../log.js";
import { isWithinDirectory } from "../platform.js";
import type { ImageMimeType } from "../types.js";

const DEFAULT_KEEP_EVENTS = 5000;
const DEFAULT_MIN_KEEP_EVENTS = 200;
const DEFAULT_EVENT_MAX_AGE_DAYS = 7;
const DEFAULT_DEDUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ARTIFACT_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const RAW_ARTIFACT_URI_RE = /artifact:\/\/[^\s"'\\<>)\]]+/g;
const ENCODED_ARTIFACT_URI_RE = /artifact%3A%2F%2F[^\s"'\\<>)\]&]+/gi;

export interface StorageMaintenanceReport {
  prunedEvents: number;
  prunedDedup: number;
  prunedArtifactRows: number;
  prunedArtifactFiles: number;
  prunedTempEntries: number;
  freedBytes: number;
  vacuumed: "none" | "incremental" | "full";
}

export interface StorageUsageSummary {
  data_dir: string;
  total_bytes: number;
  reclaimable_bytes: number;
  categories: {
    database: {
      bytes: number;
      backup_bytes: number;
      backup_count: number;
      threads: number;
      archived_threads: number;
      thread_items: number;
      events: number;
      prunable_events: number;
      dedup_rows: number;
      auto_vacuum: "none" | "full" | "incremental";
      freelist_bytes: number;
    };
    artifacts: {
      bytes: number;
      file_count: number;
      indexed_count: number;
      orphan_count: number;
      orphan_bytes: number;
    };
    engine_home: {
      bytes: number;
      temp_bytes: number;
      temp_entries: number;
      reclaimable_temp_bytes: number;
    };
    logs: {
      bytes: number;
      file_count: number;
    };
    other: {
      bytes: number;
      tmp_bytes: number;
    };
  };
}

export function pruneEvents(
  db: Database,
  options: { keepCount?: number; minKeep?: number; maxAgeDays?: number; now?: Date } = {},
): number {
  const keepCount = Math.max(1, options.keepCount ?? DEFAULT_KEEP_EVENTS);
  const minKeep = Math.max(1, Math.min(keepCount, options.minKeep ?? DEFAULT_MIN_KEEP_EVENTS));
  const maxAgeDays = Math.max(1, options.maxAgeDays ?? DEFAULT_EVENT_MAX_AGE_DAYS);
  const now = options.now ?? new Date();
  const ageCutoffIso = new Date(now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000).toISOString();

  const keepRow = db.raw.prepare("SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?").get(keepCount - 1) as { seq: number } | undefined;
  const minRow = db.raw.prepare("SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?").get(minKeep - 1) as { seq: number } | undefined;

  let deleted = 0;
  if (keepRow) {
    const res = db.raw.prepare("DELETE FROM events WHERE seq < ?").run(keepRow.seq);
    deleted += Number(res.changes ?? 0);
  }
  if (minRow) {
    const res = db.raw.prepare("DELETE FROM events WHERE seq < ? AND ts < ?").run(minRow.seq, ageCutoffIso);
    deleted += Number(res.changes ?? 0);
  }
  return deleted;
}

export function pruneCommandDedup(db: Database, options: { maxAgeMs?: number; now?: Date } = {}): number {
  const maxAgeMs = Math.max(1000, options.maxAgeMs ?? DEFAULT_DEDUP_MAX_AGE_MS);
  const cutoffIso = new Date((options.now ?? new Date()).getTime() - maxAgeMs).toISOString();
  const res = db.raw.prepare("DELETE FROM command_dedup WHERE result IS NOT NULL AND created_at < ?").run(cutoffIso);
  return Number(res.changes ?? 0);
}

function extractArtifactUrisFromText(text: string, out: Set<string>): void {
  for (const match of text.match(RAW_ARTIFACT_URI_RE) ?? []) {
    out.add(match);
  }
  for (const match of text.match(ENCODED_ARTIFACT_URI_RE) ?? []) {
    try {
      const decoded = decodeURIComponent(match);
      if (decoded.startsWith("artifact://")) out.add(decoded);
    } catch {
      // Ignore malformed percent-encoding.
    }
  }
}

export function collectReferencedArtifactUris(db: Database): Set<string> {
  const referenced = new Set<string>();
  const queries = [
    "SELECT data AS txt FROM thread_items WHERE instr(data, 'artifact://') > 0 OR instr(data, 'artifact%3A') > 0 OR instr(data, 'artifact%3a') > 0",
    "SELECT payload AS txt FROM thread_queue WHERE instr(payload, 'artifact://') > 0 OR instr(payload, 'artifact%3A') > 0 OR instr(payload, 'artifact%3a') > 0",
    "SELECT data AS txt FROM entities WHERE instr(data, 'artifact://') > 0 OR instr(data, 'artifact%3A') > 0 OR instr(data, 'artifact%3a') > 0",
  ];
  for (const sql of queries) {
    const rows = db.raw.prepare(sql).all() as Array<{ txt: string }>;
    for (const row of rows) extractArtifactUrisFromText(String(row.txt ?? ""), referenced);
  }
  return referenced;
}

function entryByteSize(target: string): number {
  try {
    const stat = lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return stat.size;
    let total = 0;
    for (const name of readdirSync(target)) total += entryByteSize(resolve(target, name));
    return total;
  } catch {
    return 0;
  }
}

export function pruneOrphanArtifacts(
  db: Database,
  artifactsDir: string,
  options: { graceMs?: number; now?: Date } = {},
): { deletedRows: number; deletedFiles: number; freedBytes: number } {
  const nowMs = (options.now ?? new Date()).getTime();
  const graceMs = Math.max(0, options.graceMs ?? DEFAULT_ARTIFACT_GRACE_MS);
  const cutoffIso = new Date(nowMs - graceMs).toISOString();
  const referenced = collectReferencedArtifactUris(db);

  const candidates = db.raw
    .prepare("SELECT uri, sha256, type FROM artifacts WHERE created_at < ?")
    .all(cutoffIso) as Array<{ uri: string; sha256: string; type: string }>;

  const toDelete = candidates.filter((row) => !referenced.has(row.uri));
  let deletedRows = 0;
  if (toDelete.length > 0) {
    const delStmt = db.raw.prepare("DELETE FROM artifacts WHERE uri = ?");
    db.transaction(() => {
      for (const row of toDelete) {
        const res = delStmt.run(row.uri);
        deletedRows += Number(res.changes ?? 0);
      }
    });
  }

  const activeShas = new Set<string>(
    (db.raw.prepare("SELECT DISTINCT sha256 FROM artifacts").all() as Array<{ sha256: string }>).map((r) => r.sha256),
  );

  let deletedFiles = 0;
  let freedBytes = 0;
  const removedPaths = new Set<string>();
  for (const row of toDelete) {
    if (activeShas.has(row.sha256)) continue;
    const ext = row.type.startsWith("image/") ? `.${mimeExtension(row.type as ImageMimeType)}` : "";
    const filePath = resolve(artifactsDir, row.sha256.slice(0, 2), `${row.sha256}${ext}`);
    if (removedPaths.has(filePath) || !isWithinDirectory(artifactsDir, filePath) || !existsSync(filePath)) continue;
    try {
      const size = statSync(filePath).size;
      rmSync(filePath, { force: true });
      removedPaths.add(filePath);
      deletedFiles += 1;
      freedBytes += size;
    } catch {
      // Skip files locked by concurrent readers.
    }
  }

  if (existsSync(artifactsDir)) {
    for (const bucket of readdirSync(artifactsDir)) {
      if (!/^[0-9a-f]{2}$/i.test(bucket)) continue;
      const bucketDir = resolve(artifactsDir, bucket);
      let entries: string[];
      try { entries = readdirSync(bucketDir); } catch { continue; }
      for (const name of entries) {
        const sha = name.split(".")[0] ?? "";
        if (!/^[0-9a-f]{64}$/i.test(sha) || activeShas.has(sha)) continue;
        const filePath = resolve(bucketDir, name);
        if (removedPaths.has(filePath) || !isWithinDirectory(artifactsDir, filePath)) continue;
        try {
          const stat = lstatSync(filePath);
          if (stat.isDirectory() || nowMs - stat.mtimeMs < graceMs) continue;
          rmSync(filePath, { force: true });
          removedPaths.add(filePath);
          deletedFiles += 1;
          freedBytes += stat.size;
        } catch {
          // Ignore transient unlink errors.
        }
      }
    }
  }

  return { deletedRows, deletedFiles, freedBytes };
}

function pruneDirByAge(dir: string, runtimeDir: string, cutoffMs: number): { deletedEntries: number; freedBytes: number } {
  if (!existsSync(dir) || !isWithinDirectory(runtimeDir, dir)) return { deletedEntries: 0, freedBytes: 0 };
  let deletedEntries = 0;
  let freedBytes = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return { deletedEntries: 0, freedBytes: 0 }; }
  for (const name of names) {
    const target = resolve(dir, name);
    if (!isWithinDirectory(dir, target)) continue;
    try {
      const stat = lstatSync(target);
      if (stat.mtimeMs >= cutoffMs) continue;
      const bytes = entryByteSize(target);
      rmSync(target, { recursive: true, force: true });
      deletedEntries += 1;
      freedBytes += bytes;
    } catch {
      // Ignore files currently in use.
    }
  }
  return { deletedEntries, freedBytes };
}

export function pruneRuntimeTempDirs(
  runtimeDir: string,
  options: { maxAgeMs?: number; now?: Date } = {},
): { deletedEntries: number; freedBytes: number } {
  const cutoffMs = (options.now ?? new Date()).getTime() - Math.max(0, options.maxAgeMs ?? DEFAULT_TEMP_MAX_AGE_MS);
  let deletedEntries = 0;
  let freedBytes = 0;

  const tmpRes = pruneDirByAge(resolve(runtimeDir, "tmp"), runtimeDir, cutoffMs);
  deletedEntries += tmpRes.deletedEntries;
  freedBytes += tmpRes.freedBytes;

  const engineHomeDir = resolve(runtimeDir, "engine-home");
  if (existsSync(engineHomeDir)) {
    let homes: string[];
    try { homes = readdirSync(engineHomeDir); } catch { homes = []; }
    for (const home of homes) {
      const dotTmp = resolve(engineHomeDir, home, ".tmp");
      const res = pruneDirByAge(dotTmp, runtimeDir, cutoffMs);
      deletedEntries += res.deletedEntries;
      freedBytes += res.freedBytes;
    }
  }

  return { deletedEntries, freedBytes };
}

export function reclaimDatabaseSpace(db: Database, options: { forceCompact?: boolean } = {}): "none" | "incremental" | "full" {
  try { db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch { /* best effort */ }
  const autoVacuum = Number((db.raw.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum?: number } | undefined)?.auto_vacuum ?? 0);
  const pageCount = Number((db.raw.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined)?.page_count ?? 0);
  const freelistCount = Number((db.raw.prepare("PRAGMA freelist_count").get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0);

  if (autoVacuum === 2 && freelistCount > 0) {
    db.raw.exec("PRAGMA incremental_vacuum;");
    return "incremental";
  }
  if (autoVacuum === 0 && (options.forceCompact ? freelistCount > 0 : (freelistCount >= 64 || (pageCount >= 128 && freelistCount / pageCount >= 0.2)))) {
    db.raw.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
    return "full";
  }
  return "none";
}

function directoryStats(dir: string): { bytes: number; files: number } {
  if (!existsSync(dir)) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  const walk = (target: string) => {
    let stat;
    try { stat = lstatSync(target); } catch { return; }
    if (stat.isSymbolicLink()) return;
    if (!stat.isDirectory()) {
      bytes += stat.size;
      files += 1;
      return;
    }
    let names: string[];
    try { names = readdirSync(target); } catch { return; }
    for (const name of names) walk(resolve(target, name));
  };
  walk(dir);
  return { bytes, files };
}

function fileSizeSafe(filePath: string): number {
  try { return lstatSync(filePath).size; } catch { return 0; }
}

function countExpiredDirEntries(dir: string, cutoffMs: number): { totalBytes: number; totalEntries: number; expiredBytes: number } {
  if (!existsSync(dir)) return { totalBytes: 0, totalEntries: 0, expiredBytes: 0 };
  let totalBytes = 0;
  let totalEntries = 0;
  let expiredBytes = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return { totalBytes: 0, totalEntries: 0, expiredBytes: 0 }; }
  for (const name of names) {
    const target = resolve(dir, name);
    try {
      const stat = lstatSync(target);
      const bytes = entryByteSize(target);
      totalBytes += bytes;
      totalEntries += 1;
      if (stat.mtimeMs < cutoffMs) expiredBytes += bytes;
    } catch {
      // Ignore transient files.
    }
  }
  return { totalBytes, totalEntries, expiredBytes };
}

export function inspectStorageUsage(options: {
  db: Database;
  runtimeDir: string;
  artifactsDir: string;
  logsDir: string;
  statePath: string;
  now?: Date;
  keepEvents?: number;
  minKeepEvents?: number;
  eventMaxAgeDays?: number;
  artifactGraceMs?: number;
  tempGraceMs?: number;
}): StorageUsageSummary {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const keepEvents = Math.max(1, options.keepEvents ?? DEFAULT_KEEP_EVENTS);
  const minKeepEvents = Math.max(1, Math.min(keepEvents, options.minKeepEvents ?? DEFAULT_MIN_KEEP_EVENTS));
  const eventMaxAgeDays = Math.max(1, options.eventMaxAgeDays ?? DEFAULT_EVENT_MAX_AGE_DAYS);
  const artifactGraceMs = Math.max(0, options.artifactGraceMs ?? DEFAULT_ARTIFACT_GRACE_MS);
  const tempGraceMs = Math.max(0, options.tempGraceMs ?? DEFAULT_TEMP_MAX_AGE_MS);

  const dbBytes = fileSizeSafe(options.statePath) + fileSizeSafe(`${options.statePath}-wal`) + fileSizeSafe(`${options.statePath}-shm`);
  const stateName = options.statePath.slice(options.statePath.lastIndexOf("/") + 1);
  let backupBytes = 0;
  let backupCount = 0;
  let rootLogBytes = 0;
  let rootLogFiles = 0;
  let otherBytes = 0;
  const knownTopDirs = new Set(["artifacts", "engine-home", "logs", "tmp"]);

  if (existsSync(options.runtimeDir)) {
    for (const name of readdirSync(options.runtimeDir)) {
      const full = resolve(options.runtimeDir, name);
      if (name === stateName || name === `${stateName}-wal` || name === `${stateName}-shm`) continue;
      if (name.startsWith(`${stateName}.bak-`)) {
        backupBytes += fileSizeSafe(full);
        if (!name.endsWith("-wal") && !name.endsWith("-shm")) backupCount += 1;
        continue;
      }
      if (name.endsWith(".log")) {
        rootLogBytes += fileSizeSafe(full);
        rootLogFiles += 1;
        continue;
      }
      if (knownTopDirs.has(name)) continue;
      otherBytes += directoryStats(full).bytes;
    }
  }

  const pageSize = Number((options.db.raw.prepare("PRAGMA page_size").get() as { page_size?: number } | undefined)?.page_size ?? 4096);
  const freelistCount = Number((options.db.raw.prepare("PRAGMA freelist_count").get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0);
  const autoVacNum = Number((options.db.raw.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum?: number } | undefined)?.auto_vacuum ?? 0);
  const autoVacuum: "none" | "full" | "incremental" = autoVacNum === 2 ? "incremental" : autoVacNum === 1 ? "full" : "none";

  const threadRows = options.db.raw.prepare("SELECT json_extract(data, '$.status') AS st, COUNT(*) AS c FROM entities WHERE kind='thread' GROUP BY st").all() as Array<{ st: string | null; c: number }>;
  let threads = 0;
  let archivedThreads = 0;
  for (const row of threadRows) {
    threads += Number(row.c);
    if (row.st === "ARCHIVED") archivedThreads += Number(row.c);
  }
  const threadItems = Number((options.db.raw.prepare("SELECT COUNT(*) AS c FROM thread_items").get() as { c: number }).c);
  const eventsCount = Number((options.db.raw.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c);
  const dedupRows = Number((options.db.raw.prepare("SELECT COUNT(*) AS c FROM command_dedup").get() as { c: number }).c);

  const ageCutoffIso = new Date(nowMs - eventMaxAgeDays * 24 * 60 * 60 * 1000).toISOString();
  const keepRow = options.db.raw.prepare("SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?").get(keepEvents - 1) as { seq: number } | undefined;
  const minRow = options.db.raw.prepare("SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?").get(minKeepEvents - 1) as { seq: number } | undefined;
  let prunableEvents = 0;
  if (keepRow || minRow) {
    const keepSeq = keepRow?.seq ?? -1;
    const minSeq = minRow?.seq ?? -1;
    prunableEvents = Number((options.db.raw
      .prepare("SELECT COUNT(*) AS c FROM events WHERE (seq < ?) OR (seq < ? AND ts < ?)")
      .get(keepSeq, minSeq, ageCutoffIso) as { c: number }).c);
  }

  const artStats = directoryStats(options.artifactsDir);
  const referenced = collectReferencedArtifactUris(options.db);
  const artCutoffIso = new Date(nowMs - artifactGraceMs).toISOString();
  const allArtifacts = options.db.raw.prepare("SELECT uri, sha256, size, created_at FROM artifacts").all() as Array<{ uri: string; sha256: string; size: number; created_at: string }>;
  const keptShas = new Set<string>();
  const orphanRows: Array<{ sha256: string; size: number }> = [];
  for (const row of allArtifacts) {
    if (row.created_at < artCutoffIso && !referenced.has(row.uri)) orphanRows.push(row);
    else keptShas.add(row.sha256);
  }
  const countedOrphanShas = new Set<string>();
  let orphanBytes = 0;
  for (const row of orphanRows) {
    if (!keptShas.has(row.sha256) && !countedOrphanShas.has(row.sha256)) {
      countedOrphanShas.add(row.sha256);
      orphanBytes += Number(row.size) || 0;
    }
  }

  const engineHomeDir = resolve(options.runtimeDir, "engine-home");
  const engineStats = directoryStats(engineHomeDir);
  const tempCutoffMs = nowMs - tempGraceMs;
  let engineTempBytes = 0;
  let engineTempEntries = 0;
  let reclaimableEngineTempBytes = 0;
  if (existsSync(engineHomeDir)) {
    for (const home of readdirSync(engineHomeDir)) {
      const res = countExpiredDirEntries(resolve(engineHomeDir, home, ".tmp"), tempCutoffMs);
      engineTempBytes += res.totalBytes;
      engineTempEntries += res.totalEntries;
      reclaimableEngineTempBytes += res.expiredBytes;
    }
  }

  const logsStats = directoryStats(options.logsDir);
  const tmpStats = countExpiredDirEntries(resolve(options.runtimeDir, "tmp"), tempCutoffMs);
  otherBytes += tmpStats.totalBytes;

  const totalLogsBytes = logsStats.bytes + rootLogBytes;
  const totalBytes = dbBytes + backupBytes + artStats.bytes + engineStats.bytes + totalLogsBytes + otherBytes;
  const freelistBytes = freelistCount * pageSize;
  const reclaimableBytes = freelistBytes + orphanBytes + reclaimableEngineTempBytes + tmpStats.expiredBytes;

  return {
    data_dir: options.runtimeDir,
    total_bytes: totalBytes,
    reclaimable_bytes: reclaimableBytes,
    categories: {
      database: {
        bytes: dbBytes,
        backup_bytes: backupBytes,
        backup_count: backupCount,
        threads,
        archived_threads: archivedThreads,
        thread_items: threadItems,
        events: eventsCount,
        prunable_events: prunableEvents,
        dedup_rows: dedupRows,
        auto_vacuum: autoVacuum,
        freelist_bytes: freelistBytes,
      },
      artifacts: {
        bytes: artStats.bytes,
        file_count: artStats.files,
        indexed_count: allArtifacts.length,
        orphan_count: orphanRows.length,
        orphan_bytes: orphanBytes,
      },
      engine_home: {
        bytes: engineStats.bytes,
        temp_bytes: engineTempBytes,
        temp_entries: engineTempEntries,
        reclaimable_temp_bytes: reclaimableEngineTempBytes,
      },
      logs: {
        bytes: totalLogsBytes,
        file_count: logsStats.files + rootLogFiles,
      },
      other: {
        bytes: otherBytes,
        tmp_bytes: tmpStats.totalBytes,
      },
    },
  };
}

export function runStorageMaintenance(options: {
  db: Database;
  runtimeDir: string;
  artifactsDir: string;
  log?: Logger;
  now?: Date;
  keepEvents?: number;
  minKeepEvents?: number;
  eventMaxAgeDays?: number;
  dedupMaxAgeMs?: number;
  artifactGraceMs?: number;
  tempMaxAgeMs?: number;
  forceCompact?: boolean;
}): StorageMaintenanceReport {
  const now = options.now ?? new Date();
  const prunedEvents = pruneEvents(options.db, {
    now,
    ...(options.keepEvents !== undefined ? { keepCount: options.keepEvents } : {}),
    ...(options.minKeepEvents !== undefined ? { minKeep: options.minKeepEvents } : {}),
    ...(options.eventMaxAgeDays !== undefined ? { maxAgeDays: options.eventMaxAgeDays } : {}),
  });
  const prunedDedup = pruneCommandDedup(options.db, {
    now,
    ...(options.dedupMaxAgeMs !== undefined ? { maxAgeMs: options.dedupMaxAgeMs } : {}),
  });
  const artifacts = pruneOrphanArtifacts(options.db, options.artifactsDir, {
    now,
    ...(options.artifactGraceMs !== undefined ? { graceMs: options.artifactGraceMs } : {}),
  });
  const temps = pruneRuntimeTempDirs(options.runtimeDir, {
    now,
    ...(options.tempMaxAgeMs !== undefined ? { maxAgeMs: options.tempMaxAgeMs } : {}),
  });
  const vacuumed = reclaimDatabaseSpace(options.db, { forceCompact: options.forceCompact });
  const report: StorageMaintenanceReport = {
    prunedEvents,
    prunedDedup,
    prunedArtifactRows: artifacts.deletedRows,
    prunedArtifactFiles: artifacts.deletedFiles,
    prunedTempEntries: temps.deletedEntries,
    freedBytes: artifacts.freedBytes + temps.freedBytes,
    vacuumed,
  };
  if (
    prunedEvents > 0 || prunedDedup > 0 || artifacts.deletedRows > 0 ||
    artifacts.deletedFiles > 0 || temps.deletedEntries > 0 || vacuumed !== "none"
  ) {
    options.log?.info("storage.maintenance.completed", { ...report });
  }
  return report;
}
