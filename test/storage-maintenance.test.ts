import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { ArtifactStore } from "../src/artifacts.js";
import { Database } from "../src/db.js";
import { CommandLog } from "../src/persistence/command-log.js";
import {
  collectReferencedArtifactUris,
  inspectStorageUsage,
  pruneCommandDedup,
  pruneEvents,
  pruneOrphanArtifacts,
  pruneRuntimeTempDirs,
  reclaimDatabaseSpace,
  runStorageMaintenance,
} from "../src/persistence/maintenance.js";
import { validateRpcParams } from "../src/rpc-schema.js";
import { isSettingsTab, parseRoute, serializeRoute } from "../src/ui/router.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function createTempRuntime() {
  const root = mkdtempSync(resolve(tmpdir(), "tomia-maint-"));
  const runtimeDir = resolve(root, "runtime");
  const artifactsDir = resolve(runtimeDir, "artifacts");
  mkdirSync(artifactsDir, { recursive: true });
  const db = new Database(resolve(runtimeDir, "state.db"));
  const artifacts = new ArtifactStore(artifactsDir, db);
  return {
    root,
    runtimeDir,
    artifactsDir,
    db,
    artifacts,
    cleanup: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("new databases enable incremental auto_vacuum and pruneEvents keeps latestSeq monotonic", () => {
  const env = createTempRuntime();
  try {
    const autoVac = env.db.raw.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number };
    assert.equal(autoVac.auto_vacuum, 2);

    const oldTs = "2020-01-01T00:00:00.000Z";
    for (let i = 0; i < 12; i++) {
      env.db.append("thread.item", { thread_id: "t1", index: i });
    }
    const maxBefore = env.db.latestSeq();
    env.db.raw.prepare("UPDATE events SET ts = ? WHERE seq <= 8").run(oldTs);

    const removed = pruneEvents(env.db, { keepCount: 10, minKeep: 3, maxAgeDays: 7, now: new Date("2026-01-01T00:00:00.000Z") });
    assert.equal(removed, 8);
    assert.equal(env.db.latestSeq(), maxBefore);
    const remaining = (env.db.raw.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c;
    assert.equal(remaining, 4);

    const deletedThreadEvents = env.db.eventStore.deleteForThread("t1");
    assert.equal(deletedThreadEvents, 3, "must preserve MAX(seq) row while deleting older thread events");
    assert.equal(env.db.latestSeq(), maxBefore);
  } finally {
    env.cleanup();
  }
});

test("pruneCommandDedup removes expired completed claims and keeps in-flight claims", () => {
  const env = createTempRuntime();
  try {
    const log = new CommandLog(env.db);
    log.claim("k-old-done", "thread.send");
    log.complete("k-old-done", { ok: true });
    log.claim("k-old-pending", "thread.send");
    log.claim("k-fresh-done", "thread.send");
    log.complete("k-fresh-done", { ok: true });

    env.db.raw.prepare("UPDATE command_dedup SET created_at = ? WHERE key IN ('k-old-done', 'k-old-pending')").run("2020-01-01T00:00:00.000Z");

    const pruned = pruneCommandDedup(env.db, { maxAgeMs: 60_000, now: new Date("2026-01-01T00:00:00.000Z") });
    assert.equal(pruned, 1);
    assert.deepEqual(log.claim("k-old-pending", "thread.send"), { status: "pending" });
    assert.deepEqual(log.claim("k-fresh-done", "thread.send"), { status: "done", result: { ok: true } });
  } finally {
    env.cleanup();
  }
});

test("pruneOrphanArtifacts protects raw, URL-encoded, queued, entity, shared-sha, and grace-period artifacts", () => {
  const env = createTempRuntime();
  try {
    const rawRef = env.artifacts.put("handoff", "raw referenced", "t1");
    const encodedImg = env.artifacts.putImage(TINY_PNG, "assistant", "gen.png");
    const queuedRef = env.artifacts.put("attachment", "queued doc", "t1");
    const entityRef = env.artifacts.put("turn_snapshot", "diff --git a b", "t1");
    const sharedKeep = env.artifacts.put("doc", "shared body", "keep");
    const sharedOrphan = env.artifacts.put("doc", "shared body", "orphan");
    const orphanOld = env.artifacts.put("doc", "dead body", "orphan");
    const orphanFresh = env.artifacts.put("doc", "draft body", "orphan");

    env.db.appendThreadItem("t1", "assistant", {
      text: `See ${rawRef.uri} and ![img](/api/artifact/raw?uri=${encodeURIComponent(encodedImg.uri)}) and ${sharedKeep.uri}`,
    });
    env.db.replaceThreadQueue("t1", [{
      id: "q1",
      text: "queued",
      attachments: [{ uri: queuedRef.uri, kind: "file", name: "doc.txt", mime_type: "text/plain", size: 10, line_count: 1, preview: "queued doc", truncated: false }],
      created_at: new Date().toISOString(),
    }]);
    env.db.put("turn_snapshot", "snap1", { id: "snap1", thread_id: "t1", diff_uri: entityRef.uri });

    const oldIso = "2020-01-01T00:00:00.000Z";
    env.db.raw.prepare("UPDATE artifacts SET created_at = ? WHERE uri != ?").run(oldIso, orphanFresh.uri);

    const refs = collectReferencedArtifactUris(env.db);
    assert.ok(refs.has(rawRef.uri));
    assert.ok(refs.has(encodedImg.uri));
    assert.ok(refs.has(queuedRef.uri));
    assert.ok(refs.has(entityRef.uri));
    assert.ok(refs.has(sharedKeep.uri));

    const orphanPath = env.artifacts.pathFor(orphanOld.uri);
    const sharedPath = env.artifacts.pathFor(sharedKeep.uri);
    assert.equal(existsSync(orphanPath), true);

    const res = pruneOrphanArtifacts(env.db, env.artifactsDir, { graceMs: 60_000, now: new Date("2026-01-01T00:00:00.000Z") });
    assert.equal(res.deletedRows, 2, "must remove sharedOrphan and orphanOld rows");
    assert.equal(res.deletedFiles, 1, "must remove only orphanOld file because sharedKeep still needs sharedPath");
    assert.equal(existsSync(orphanPath), false);
    assert.equal(existsSync(sharedPath), true);
    assert.ok(env.db.artifact(orphanFresh.uri), "fresh artifact inside grace period must stay");
    assert.ok(env.db.artifact(encodedImg.uri), "URL-encoded image artifact must stay");
    assert.equal(env.db.artifact(sharedOrphan.uri), undefined);
  } finally {
    env.cleanup();
  }
});

test("pruneRuntimeTempDirs and runStorageMaintenance clean expired engine .tmp and reclaim DB space", () => {
  const env = createTempRuntime();
  try {
    const tmpOld = resolve(env.runtimeDir, "tmp", "stale-index");
    const tmpFresh = resolve(env.runtimeDir, "tmp", "active-index");
    const codexTmpDir = resolve(env.runtimeDir, "engine-home", "codex-magpie", ".tmp", "plugins");
    const codexAuth = resolve(env.runtimeDir, "engine-home", "codex-magpie", "auth.json");
    mkdirSync(resolve(env.runtimeDir, "tmp"), { recursive: true });
    mkdirSync(codexTmpDir, { recursive: true });
    writeFileSync(tmpOld, "old-tmp");
    writeFileSync(tmpFresh, "fresh-tmp");
    writeFileSync(resolve(codexTmpDir, "blob.bin"), "x".repeat(4096));
    writeFileSync(codexAuth, "{}");

    const oldDate = new Date("2020-01-01T00:00:00.000Z");
    utimesSync(tmpOld, oldDate, oldDate);
    utimesSync(codexTmpDir, oldDate, oldDate);

    const tempRes = pruneRuntimeTempDirs(env.runtimeDir, { maxAgeMs: 60_000, now: new Date("2026-01-01T00:00:00.000Z") });
    assert.equal(tempRes.deletedEntries, 2);
    assert.ok(tempRes.freedBytes >= 4096);
    assert.equal(existsSync(tmpOld), false);
    assert.equal(existsSync(codexTmpDir), false);
    assert.equal(existsSync(tmpFresh), true);
    assert.equal(existsSync(codexAuth), true, "never touch non-.tmp engine files");

    for (let i = 0; i < 40; i++) env.db.append("thread.item", { payload: "z".repeat(4000), i });
    const report = runStorageMaintenance({
      db: env.db,
      runtimeDir: env.runtimeDir,
      artifactsDir: env.artifactsDir,
      keepEvents: 5,
      minKeepEvents: 5,
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    assert.equal(report.prunedEvents, 35);
    assert.equal(report.vacuumed, "incremental");
    assert.equal(reclaimDatabaseSpace(env.db), "none");
  } finally {
    env.cleanup();
  }
});

test("inspectStorageUsage summarizes categories and storage RPC/route schemas are registered", () => {
  const env = createTempRuntime();
  try {
    const logsDir = resolve(env.runtimeDir, "logs");
    const engineTmp = resolve(env.runtimeDir, "engine-home", "codex-magpie", ".tmp", "cache.bin");
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(resolve(env.runtimeDir, "engine-home", "codex-magpie", ".tmp"), { recursive: true });
    writeFileSync(resolve(logsDir, "tomia.jsonl"), "log-line\n");
    writeFileSync(engineTmp, "a".repeat(8192));
    const oldDate = new Date("2020-01-01T00:00:00.000Z");
    utimesSync(engineTmp, oldDate, oldDate);

    const orphan = env.artifacts.put("doc", "orphan content", "old");
    env.db.raw.prepare("UPDATE artifacts SET created_at = ? WHERE uri = ?").run(oldDate.toISOString(), orphan.uri);
    env.db.put("thread", "t1", { id: "t1", status: "IDLE" });
    env.db.put("thread", "t2", { id: "t2", status: "ARCHIVED" });

    const summary = inspectStorageUsage({
      db: env.db,
      runtimeDir: env.runtimeDir,
      artifactsDir: env.artifactsDir,
      logsDir,
      statePath: resolve(env.runtimeDir, "state.db"),
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    assert.equal(summary.categories.database.threads, 2);
    assert.equal(summary.categories.database.archived_threads, 1);
    assert.equal(summary.categories.artifacts.orphan_count, 1);
    assert.ok(summary.categories.engine_home.reclaimable_temp_bytes >= 8192);
    assert.ok(summary.categories.logs.bytes > 0);
    assert.ok(summary.reclaimable_bytes >= 8192);

    assert.doesNotThrow(() => validateRpcParams("storage.summary", {}));
    assert.doesNotThrow(() => validateRpcParams("storage.cleanup", {}));
    assert.equal(isSettingsTab("storage"), true);
    assert.deepEqual(parseRoute("/settings/storage"), { view: "settings", tab: "storage" });
    assert.equal(serializeRoute({ view: "settings", tab: "storage" }), "/settings/storage");
  } finally {
    env.cleanup();
  }
});

test("listThreadItems returns all items beyond 500 and getThreadItemByKey resolves latest items", () => {
  const env = createTempRuntime();
  try {
    for (let i = 1; i <= 540; i++) {
      env.db.upsertThreadItem("long-thread", `item:${i}`, i % 2 === 0 ? "assistant" : "user", { text: `msg-${i}` });
    }
    const all = env.db.listThreadItems("long-thread");
    assert.equal(all.length, 540);
    assert.equal(all.at(-1)?.data.text, "msg-540");
    assert.equal(env.db.listThreadItems("long-thread", 0, 50).length, 50);
    const latest = env.db.getThreadItemByKey("long-thread", "item:540");
    assert.equal(latest?.data.text, "msg-540");
  } finally {
    env.cleanup();
  }
});
