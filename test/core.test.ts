import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { Database } from "../src/db.js";
import { RpcServer } from "../src/rpc-server.js";
import { runCommand } from "../src/git.js";
import { MessageQueue } from "../src/queue.js";
import { ArtifactStore } from "../src/artifacts.js";
import { decideCommand, pathAllowed, pathsOverlap, redact } from "../src/policy.js";
import { validateTasks, parseDuration, defaultPolicy } from "../src/config.js";
import { testRoot, makeRepo, writePipeline, commitConfig, makeOrchestrator, cleanup } from "./helpers.js";
import { runGate } from "../src/gates.js";
import { loadConfig } from "../src/config.js";
import { TomiaRpcTest } from "./rpc-helper.js";
import type { TaskBrief } from "../src/types.js";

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
  assert.equal(decideCommand("git push origin main", policy).action, "deny");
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
  mkdirSync(testRoot, { recursive: true });
  const socket = resolve(testRoot, `${randomUUID()}.sock`);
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

void existsSync;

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
  mkdirSync(testRoot, { recursive: true });
  const socketPath = resolve(testRoot, `${randomUUID()}.sock`);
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
