import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "../src/db.js";
import { CommittedEventBus } from "../src/event-bus.js";
import { RpcValidationError, toRpcError, validateRpcParams } from "../src/rpc-schema.js";
import { TomiaDaemon } from "../src/daemon-runtime.js";
import { cleanup, commitConfig, makeRepo, testRoot, writePipeline } from "./helpers.js";

after(cleanup);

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
