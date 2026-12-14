import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Database } from "../src/db.js";
import { CommandLog } from "../src/persistence/command-log.js";
import { TomiaDaemon } from "../src/daemon-runtime.js";
import { loadTasks } from "../src/config.js";
import { cleanup, commitConfig, makeRepo, testRoot, writePipeline } from "./helpers.js";
import type { RunRecord } from "../src/types.js";

after(cleanup);

test("CommandLog deduplicates across database reconnects", () => {
  mkdirSync(testRoot, { recursive: true });
  const path = resolve(testRoot, `${randomUUID()}.db`);
  const db1 = new Database(path);
  const log1 = new CommandLog(db1);
  assert.equal(log1.claim("run.create:k1", "run.create").status, "new");
  log1.complete("run.create:k1", { id: "run-1" });
  db1.close();

  const db2 = new Database(path);
  const log2 = new CommandLog(db2);
  const replay = log2.claim("run.create:k1", "run.create");
  assert.equal(replay.status, "done");
  assert.deepEqual(replay.status === "done" ? replay.result : undefined, { id: "run-1" });
  log2.release("run.create:k1");
  assert.equal(log2.claim("run.create:k1", "run.create").status, "new");
  db2.close();
});

test("Database facade keeps entity, event, thread and queue stores coherent", () => {
  mkdirSync(testRoot, { recursive: true });
  const db = new Database(resolve(testRoot, `${randomUUID()}.db`));
  const seen: number[] = [];
  db.onEvent((event) => seen.push(event.seq));
  const seq = db.commit("x", "1", { value: 1 }, "x.created");
  assert.deepEqual(seen, [seq]);
  assert.deepEqual(db.get("x", "1"), { value: 1 });
  assert.equal(db.list<{ value: number }>("x").length, 1);
  const item = db.appendThreadItem("t1", "user", { text: "hi" });
  const upserted = db.upsertThreadItem("t1", "k1", "assistant", { text: "yo" });
  assert.equal(db.listThreadItems("t1").length, 2);
  assert.equal(item.seq < upserted.seq, true);
  db.replaceThreadQueue("t1", [{ id: "q1", text: "a", created_at: new Date().toISOString() }]);
  assert.deepEqual(db.listThreadQueue("t1").map((row) => row.id), ["q1"]);
  db.clearThreadQueue("t1");
  assert.deepEqual(db.listThreadQueue("t1"), []);
  db.close();
});

test("idempotency_key makes run.create safe to retry over RPC", async () => {
  const root = await makeRepo("p3-idempotent");
  writePipeline(root);
  await commitConfig(root);
  const daemon = new TomiaDaemon(root);
  await daemon.start();
  try {
    const tasks = loadTasks(root);
    const first = await daemon.router.handle("run.create", { tasks, idempotency_key: "dup-1" }) as RunRecord;
    const replay = await daemon.router.handle("run.create", { tasks, idempotency_key: "dup-1" }) as RunRecord;
    assert.equal(replay.id, first.id, "same idempotency key replays the cached result");
    const runs = await daemon.router.handle("run.list", {}) as RunRecord[];
    assert.equal(runs.length, 1, "duplicate request does not create a second run");

    const other = await daemon.router.handle("run.create", { tasks, idempotency_key: "dup-2" }) as RunRecord;
    assert.notEqual(other.id, first.id);
    assert.equal((await daemon.router.handle("run.list", {}) as RunRecord[]).length, 2);
  } finally {
    await daemon.stop();
  }
});

test("appendThreadItemWithEvent commits item and event together", () => {
  mkdirSync(testRoot, { recursive: true });
  const db = new Database(resolve(testRoot, `${randomUUID()}.db`));
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  db.onEvent((event) => events.push({ type: event.type, payload: event.payload }));
  const item = db.appendThreadItemWithEvent("t1", "notice", { kind: "x" }, { worker_id: "w1" });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "thread.item");
  assert.equal((events[0]?.payload as { item: { seq: number } }).item.seq, item.seq);
  assert.equal(db.listThreadItems("t1").length, 1);
  db.close();
});

test("schema version migrates, backs up legacy databases and preserves data", () => {
  mkdirSync(testRoot, { recursive: true });
  const freshPath = resolve(testRoot, `${randomUUID()}.db`);
  const fresh = new Database(freshPath);
  assert.equal(fresh.schemaVersion(), 1);
  fresh.close();
  const reopened = new Database(freshPath);
  assert.equal(reopened.schemaVersion(), 1);
  reopened.close();

  const legacyPath = resolve(testRoot, `${randomUUID()}.db`);
  const raw = new DatabaseSync(legacyPath);
  raw.exec("CREATE TABLE entities(kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(kind,id));");
  raw.prepare("INSERT INTO entities(kind,id,data,updated_at) VALUES(?,?,?,?)").run("x", "1", JSON.stringify({ v: 1 }), new Date().toISOString());
  raw.close();

  const migrated = new Database(legacyPath);
  assert.equal(migrated.schemaVersion(), 1);
  assert.deepEqual(migrated.get("x", "1"), { v: 1 });
  migrated.close();
  const backups = readdirSync(dirname(legacyPath)).filter((name) => name.startsWith(`${legacyPath.split("/").pop()}.bak-`));
  assert.ok(backups.length > 0, "legacy database is backed up before migration");
});
