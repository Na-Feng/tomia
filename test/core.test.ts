import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { Database } from "../src/db.js";
import { CommittedEventBus } from "../src/event-bus.js";
import { RpcValidationError, toRpcError, validateRpcParams } from "../src/rpc-schema.js";
import { CommandLog } from "../src/persistence/command-log.js";
import { TomiaDaemon } from "../src/daemon-runtime.js";
import { RpcServer } from "../src/rpc-server.js";
import { socketAddress } from "../src/platform.js";
import { runCommand } from "../src/git.js";
import { MessageQueue } from "../src/queue.js";
import { ArtifactStore } from "../src/artifacts.js";
import { decideCommand, pathAllowed, pathsOverlap, redact } from "../src/policy.js";
import { validateTasks, parseDuration, defaultPolicy, loadConfig, loadTasks } from "../src/config.js";
import { testRoot, makeRepo, writePipeline, commitConfig, makeOrchestrator, cleanup } from "./helpers.js";
import { runGate } from "../src/gates.js";
import { TomiaRpcTest } from "./rpc-helper.js";
import type { RunRecord, TaskBrief } from "../src/types.js";

after(cleanup);

test("database transaction rolls back state and events", () => {
  mkdirSync(testRoot, { recursive: true });
  const db = new Database(resolve(testRoot, `${randomUUID()}.db`));
  assert.throws(() => db.transaction(() => {
    db.put("x", "1", { value: 1 });
    db.append("x.created");
    throw new Error("rollback");
  }), /rollback/);
  assert.equal(db.get("x", "1"), undefined);
  assert.equal(db.events().length, 0);
  db.close();
});

test("queue supports update, cancel, merge and uncertain delivery", () => {
  mkdirSync(testRoot, { recursive: true });
  const db = new Database(resolve(testRoot, `${randomUUID()}.db`));
  const queue = new MessageQueue(db, () => undefined);
  const first = queue.enqueue("w", "a", "lead");
  const second = queue.enqueue("w", "b", "lead");
  const third = queue.enqueue("w", "c", "lead");
  assert.throws(() => queue.update(first.id, 99, "x"), /version conflict/);
  assert.equal(queue.update(first.id, first.version, "a2").body, "a2");
  const merged = queue.merge("w", [first.id, second.id]);
  assert.match(merged.body, /a2\n\nb/);
  assert.equal(queue.list("w").find((message) => message.id === second.id)?.state, "withdrawn");
  const next = queue.next("w");
  assert.equal(next?.id, merged.id);
  queue.uncertain(merged.id);
  assert.equal(queue.hasUncertain("w"), true);
  assert.equal(queue.list("w").some((message) => message.state === "queued"), true);
  assert.throws(() => queue.cancel(merged.id), /already in delivery/);
  queue.cancel(third.id);
  assert.equal(queue.list("w").find((message) => message.id === third.id)?.state, "withdrawn");
  db.close();
});

test("artifact store is content addressed and supports slices", () => {
  mkdirSync(testRoot, { recursive: true });
  const root = resolve(testRoot, `artifacts-${randomUUID()}`);
  const db = new Database(resolve(testRoot, `${randomUUID()}.db`));
  const store = new ArtifactStore(root, db, ["supersecret"]);
  const artifact = store.put("log", "line1\nline2 supersecret\nline3", "test", { task_id: "T", round: 2 });
  assert.equal(store.get(artifact.uri).total_lines, 3);
  assert.equal(store.get(artifact.uri, { offset: 1, limit: 1 }).text, "line2 [REDACTED]");
  assert.equal(store.get(artifact.uri, { grep: "line3" }).text, "line3");
  db.close();
});

test("policy matches commands and paths and redacts secrets", () => {
  const policy = defaultPolicy;
  assert.equal(decideCommand("git status", policy).action, "allow");
  assert.equal(decideCommand("git push origin main", policy).action, "escalate");
  assert.equal(decideCommand("sudo rm -rf /tmp/x", policy).action, "deny");
  assert.equal(decideCommand("unknown-tool --x", policy).action, "escalate");
  assert.equal(pathAllowed("src/a.ts", ["src/**"]), true);
  assert.equal(pathAllowed("test/a.ts", ["src/**"]), false);
  assert.equal(pathsOverlap(["src/**"], ["src/auth/**"]), true);
  assert.equal(pathsOverlap(["src/auth/**"], ["test/**"]), false);
  assert.equal(redact("token=abcdefgh12345678 sk-abcdefghijklmnop"), "token=[REDACTED] [REDACTED]");
  assert.equal(parseDuration("2m"), 120000);
});

test("task graph rejects cycles and duplicate ids", () => {
  const tasks = [
    task("A", ["B"]), task("B", ["A"]),
  ];
  assert.throws(() => validateTasks(tasks), /cycle/);
  assert.throws(() => validateTasks([task("A", []), task("A", [])]), /Duplicate/);
  assert.throws(() => validateTasks([task("A", ["Z"])]), /unknown dependency/);
});

test("gate blocks out-of-scope files, protected config and deleted tests", async () => {
  const root = await makeRepo("gate");
  writePipeline(root);
  mkdirSync(resolve(root, "src"), { recursive: true });
  writeFileSync(resolve(root, "src/hello.test.ts"), "test('a', () => {})\n");
  await commitConfig(root, "base");
  const base = (await import("../src/git.js")).currentCommit;
  const baseSha = await base(root);
  writeFileSync(resolve(root, "src/new.ts"), "export const a = 1\n");
  writeFileSync(resolve(root, "outside.ts"), "bad\n");
  writeFileSync(resolve(root, "src/hello.test.ts"), "");
  writeFileSync(resolve(root, ".tomia/policy.yaml"), readFileSync(resolve(root, ".tomia/policy.yaml"), "utf8") + "\n");
  const config = loadConfig(root);
  const task = {
    id: "T", run_id: "r", brief: { id: "T", title: "t", goal: "g", acceptance: ["a"], scope: { paths: ["**"] }, non_goals: [], depends_on: [] },
    status: "RUNNING", stage: "gate", bounces: {}, attempts: {}, base_commit: baseSha, head_commit: "", worktree: root, branch: "b",
    spend: { usd: 0, input_tokens: 0, output_tokens: 0, turns: 0 }, findings: [], finding_history: [], unsolved: [],
  } as const;
  const report = await runGate({ root, runtime: resolve(root, ".tomia/runtime"), task: { ...task, status: "RUNNING" } as never, base: baseSha, pipeline: config.pipeline, policy: config.policy, env: {}, secrets: [] }, [
    { id: "protect", builtin: "protected_paths" },
  ]);
  assert.equal(report.passed, false);
  const count = await runGate({ root, runtime: resolve(root, ".tomia/runtime"), task: { ...task, status: "RUNNING" } as never, base: baseSha, pipeline: config.pipeline, policy: config.policy, env: {}, secrets: [] }, [
    { id: "tests", builtin: "test_count_regression" },
  ]);
  assert.equal(count.passed, false);
  assert.match(count.checks[0]?.output ?? "", /base=1, head=0/);
});

test("RPC server handles requests and broadcasts events", async () => {
  const dir = resolve(testRoot, `rpc-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  const socket = socketAddress(dir);
  const server = new TomiaRpcTest(socket);
  await server.start();
  const result = await server.call("ping");
  assert.equal((result as { ok: boolean }).ok, true);
  const event = new Promise<unknown>((resolveEvent) => {
    server.client.onEvent((value) => resolveEvent(value));
    server.broadcast("event", { seq: 1, type: "test" });
  });
  assert.deepEqual(await event, { seq: 1, type: "test" });
  await server.stop();
});

test("recovery marks uncertain scheduled steps", async () => {
  const root = await makeRepo("recover");
  writePipeline(root);
  await commitConfig(root);
  const { orchestrator, db } = makeOrchestrator(root);
  const tasks = [task("T-1", [])];
  const run = await orchestrator.createRun(root, tasks);
  const record = orchestrator.task("T-1");
  assert.ok(record);
  record.status = "RUNNING";
  db.put("task", record.id, record);
  db.put("step", "s1", { id: "s1", task_id: "T-1", stage: "implement", attempt: 1, idem_key: "k", status: "SCHEDULED", started_at: new Date().toISOString() });
  orchestrator.recover();
  assert.equal(orchestrator.task("T-1")?.status, "ESCALATED");
  assert.match(orchestrator.task("T-1")?.error ?? "", /uncertain/);
  assert.ok(run.id);
  await orchestrator.shutdown();
  db.close();
});

function task(id: string, depends: string[]): TaskBrief {
  return { id, title: id, goal: id, acceptance: ["ok"], scope: { paths: ["src/**"] }, non_goals: [], depends_on: depends };
}

test("database publishes events only after commit and isolates listener failures", () => {
  mkdirSync(testRoot, { recursive: true });
  const errors: unknown[] = [];
  const db = new Database(resolve(testRoot, `${randomUUID()}.db`), { onListenerError: (error) => errors.push(error) });
  const seen: number[] = [];
  let duringTx = 0;
  db.onEvent((event) => seen.push(event.seq));
  db.onEvent(() => { duringTx++; });
  db.transaction(() => {
    db.append("tx.inside");
    assert.equal(duringTx, 0, "listener must not run inside an open transaction");
  });
  assert.equal(duringTx, 1, "listener runs exactly once after commit");

  const seq = db.commit("x", "1", { value: 1 }, "x.created");
  const stored = db.events();
  assert.equal(stored.at(-1)?.seq, seq);
  assert.equal(stored.at(-1)?.type, "x.created");
  assert.ok(seen.includes(seq));

  db.onEvent(() => { throw new Error("listener boom"); });
  const before = seen.length;
  const second = db.commit("x", "2", { value: 2 }, "x.created");
  assert.equal(errors.length, 1, "throwing listener is reported");
  assert.ok(seen.includes(second), "other listeners still receive the event");

  assert.throws(() => db.transaction(() => { db.put("y", "1", { value: 1 }); db.append("y.created"); throw new Error("rollback"); }), /rollback/);
  assert.equal(seen.length, before + 1, "rolled back transaction publishes nothing");
  db.close();
});

test("runCommand enforces stdout size limit", async () => {
  mkdirSync(testRoot, { recursive: true });
  await assert.rejects(
    () => runCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(6*1024*1024))"], testRoot, {}, 30_000),
    /stdout exceeded/,
  );
});

test("RPC server rejects oversized request lines", async () => {
  const dir = resolve(testRoot, `rpc-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  const socketPath = socketAddress(dir);
  const server = new RpcServer(async () => ({ ok: true }), () => undefined);
  await server.listen(socketPath);
  const response = await new Promise<string>((resolveResponse, rejectResponse) => {
    const socket = connect(socketPath);
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${"x".repeat(1024 * 1024 + 16)}\n`));
    socket.on("data", (chunk: string) => { data += chunk; });
    socket.on("end", () => resolveResponse(data));
    socket.on("close", () => resolveResponse(data));
    socket.on("error", rejectResponse);
  });
  assert.match(response, /-32001/);
  await server.close(socketPath);
});

test("validateRpcParams accepts valid params and rejects wrong types with -32602", () => {
  assert.doesNotThrow(() => validateRpcParams("thread.create", { engine: "codex", workspace_mode: "project" }));
  assert.doesNotThrow(() => validateRpcParams("unknown.method", { anything: 1 }));

  assert.throws(
    () => validateRpcParams("thread.create", { engine: "bogus" }),
    (error: unknown) => error instanceof RpcValidationError && error.code === -32602 && error.issues.some((issue) => issue.path === "engine"),
  );
  assert.throws(
    () => validateRpcParams("approval.decide", { approval_id: "a", approved: "yes" }),
    (error: unknown) => error instanceof RpcValidationError && error.issues.some((issue) => issue.path === "approved"),
  );
  assert.throws(
    () => validateRpcParams("run.create", { tasks: [] }),
    (error: unknown) => error instanceof RpcValidationError && error.issues.some((issue) => issue.path === "tasks"),
  );
  assert.throws(
    () => validateRpcParams("queue.update", { message_id: "m", version: "3", body: "x" }),
    (error: unknown) => error instanceof RpcValidationError && error.issues.some((issue) => issue.path === "version"),
  );
});

test("toRpcError maps validation errors to -32602 and others to -32000", () => {
  const validation = toRpcError(new RpcValidationError("thread.create", [{ path: "engine", message: "Invalid" }]));
  assert.equal(validation.code, -32602);
  assert.deepEqual(validation.data, { issues: [{ path: "engine", message: "Invalid" }] });

  const generic = toRpcError(new Error("boom"));
  assert.deepEqual(generic, { code: -32000, message: "boom" });
});

test("CommittedEventBus fans out committed events and isolates sink failures", () => {
  mkdirSync(testRoot, { recursive: true });
  const db = new Database(resolve(testRoot, `${randomUUID()}.db`));
  const sinkErrors: unknown[] = [];
  const bus = new CommittedEventBus(db, (error) => sinkErrors.push(error));
  const seen: number[] = [];
  const unsubscribe = bus.subscribe((event) => seen.push(event.seq));
  bus.subscribe(() => { throw new Error("sink boom"); });

  const seq = db.commit("x", "1", { value: 1 }, "x.created");
  assert.deepEqual(seen, [seq], "all sinks receive the committed event");
  assert.equal(sinkErrors.length, 1, "throwing sink is reported");

  assert.throws(() => db.transaction(() => { db.put("y", "1", { value: 1 }); db.append("y.created"); throw new Error("rollback"); }), /rollback/);
  assert.deepEqual(seen, [seq], "rolled back events are never fanned out");

  unsubscribe();
  const second = db.commit("x", "2", { value: 2 }, "x.created");
  assert.deepEqual(seen, [seq], "unsubscribed sink stops receiving");

  bus.close();
  db.commit("x", "3", { value: 3 }, "x.created");
  assert.deepEqual(seen, [seq]);
  assert.ok(second > seq);
  db.close();
});

test("daemon web RPC returns -32602 for schema violations", async () => {
  const root = await makeRepo("p1-rpc-daemon");
  writePipeline(root);
  writeFileSync(resolve(root, "seed.txt"), "seed\n");
  await commitConfig(root);
  const daemon = new TomiaDaemon(root);
  await daemon.start();
  try {
    const info = daemon.readyInfo();
    const response = await fetch(`http://127.0.0.1:${info.port}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tomia-token": info.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "approval.decide", params: { approval_id: "x", approved: "yes" } }),
    });
    const body = await response.json() as { error?: { code?: number; data?: { issues?: unknown[] } } };
    assert.equal(body.error?.code, -32602);
    assert.ok(Array.isArray(body.error?.data?.issues) && body.error!.data!.issues!.length > 0);
  } finally {
    await daemon.stop();
  }
});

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

  const staleBackups = Array.from({ length: 6 }, (_, index) => resolve(testRoot, `${basename(legacyPath)}.bak-2000-01-01T00-00-00-000Z-${index}`));
  for (const file of staleBackups) writeFileSync(file, "stale");

  const migrated = new Database(legacyPath);
  assert.equal(migrated.schemaVersion(), 1);
  assert.deepEqual(migrated.get("x", "1"), { v: 1 });
  migrated.close();
  const staleNames = new Set(staleBackups.map((file) => basename(file)));
  const backups = readdirSync(dirname(legacyPath)).filter((name) => name.startsWith(`${basename(legacyPath)}.bak-`) && !name.endsWith("-wal") && !name.endsWith("-shm"));
  assert.ok(backups.some((name) => !staleNames.has(name)), "legacy database is backed up before migration");
  assert.equal(backups.length, 5, "migration backups are pruned to the retention limit");
});
