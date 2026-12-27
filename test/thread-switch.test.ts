import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AsyncQueue } from "../src/adapters/util.js";
import { Logger } from "../src/log.js";
import { loadConfig } from "../src/config.js";
import { ThreadManager } from "../src/threads.js";
import { ThreadLifecycleService } from "../src/thread-lifecycle.js";
import { buildStructuredHandoff } from "../src/thread-handoff.js";
import type { EngineAdapter, EngineEvent, EngineName, SessionHandle, SessionSpec, TurnInput, TurnReceipt } from "../src/types.js";
import { cleanup, commitConfig, makeOrchestrator, makeRepo, waitFor, writePipeline } from "./helpers.js";

after(async () => { await cleanup(); });

function makeStubAdapter(engine: EngineName, options: {
  onCompact?: () => Promise<{ summary?: string; native: true }>;
  onClose?: () => Promise<void>;
  onOpen?: (spec: SessionSpec) => void;
  onSendTurn?: (input: TurnInput) => void;
} = {}): EngineAdapter {
  const queues = new Map<string, AsyncQueue<EngineEvent>>();
  return {
    engine,
    capabilities: async () => ({ imageInput: true }),
    async open(spec: SessionSpec): Promise<SessionHandle> {
      options.onOpen?.(spec);
      const q = new AsyncQueue<EngineEvent>();
      queues.set(spec.sessionId, q);
      q.push({ type: "session.opened", ref: `${engine}-ref-${spec.sessionId}` });
      return { sessionId: spec.sessionId, engineSessionRef: `${engine}-ref-${spec.sessionId}` };
    },
    async resume(ref: string, spec: SessionSpec): Promise<SessionHandle> {
      options.onOpen?.(spec);
      const q = new AsyncQueue<EngineEvent>();
      queues.set(spec.sessionId, q);
      return { sessionId: spec.sessionId, engineSessionRef: ref };
    },
    async sendTurn(handle: SessionHandle, input: TurnInput): Promise<TurnReceipt> {
      options.onSendTurn?.(input);
      const q = queues.get(handle.sessionId);
      q?.push({ type: "message.completed", text: `${engine}:ok` });
      q?.push({ type: "turn.completed", outcome: "done" });
      return { accepted: true, delivery: "native" };
    },
    async steer(): Promise<TurnReceipt> { return { accepted: false, delivery: "queued" }; },
    async interrupt(): Promise<void> { return undefined; },
    async respond(): Promise<void> { return undefined; },
    async suspend(handle: SessionHandle): Promise<void> { queues.get(handle.sessionId)?.close(); },
    async close(handle: SessionHandle): Promise<void> {
      await options.onClose?.();
      queues.get(handle.sessionId)?.close();
      queues.delete(handle.sessionId);
    },
    ...(options.onCompact ? { compact: options.onCompact } : {}),
    async *events(handle: SessionHandle): AsyncIterable<EngineEvent> {
      const q = queues.get(handle.sessionId);
      if (q) yield* q;
    },
  };
}

test("thread.configure returns immediately without invoking hot handoff or blocking on slow adapter close, and serializes close before next open", async () => {
  const root = await makeRepo("fast-switch");
  writePipeline(root);
  await commitConfig(root);
  const { orchestrator, db } = makeOrchestrator(root);
  const paths = {
    project: root, config: resolve(root, ".tomia"), runtime: resolve(root, ".tomia/runtime"),
    state: resolve(root, ".tomia/runtime/state.db"), artifacts: resolve(root, ".tomia/runtime/artifacts"),
    worktrees: resolve(root, ".tomia/runtime/worktrees"), logs: resolve(root, ".tomia/runtime/logs"),
    socket: resolve(root, ".tomia/runtime/tomiad.sock"),
  };

  let compactCalled = 0;
  let releaseClose!: () => void;
  let closeFinished = false;
  const order: string[] = [];
  const receivedTurns: TurnInput[] = [];

  const codexAdapter = makeStubAdapter("codex", {
    onCompact: async () => { compactCalled += 1; return { summary: "should not run", native: true }; },
    onClose: async () => {
      order.push("codex:close:start");
      await new Promise<void>((resolveWait) => { releaseClose = resolveWait; });
      closeFinished = true;
      order.push("codex:close:end");
    },
  });
  const claudeAdapter = makeStubAdapter("claude-code", {
    onOpen: () => { order.push("claude:open"); },
    onSendTurn: (input) => { receivedTurns.push(input); },
  });

  const threads = new ThreadManager({
    paths, db, log: new Logger(paths.logs), config: loadConfig(root),
    adapters: new Map<string, EngineAdapter>([["codex", codexAdapter], ["claude-code", claudeAdapter]]),
    artifacts: orchestrator.artifacts, approvals: orchestrator.approvals,
  });

  const created = await threads.create({ engine: "codex", model: "gpt-5" });
  await threads.send(created.id, { text: "A".repeat(4500) });
  await waitFor(() => threads.get(created.id).thread.status === "IDLE");

  const stored = db.get<typeof created>("thread", created.id)!;
  stored.usage = { input_tokens: 30_000, output_tokens: 500, context_tokens: 30_000, cost_usd: 0.1, updated_at: new Date().toISOString() };
  db.put("thread", stored.id, stored);

  db.appendThreadItem(created.id, "tool", { name: "Edit", category: "edit", file_path: "src/app.ts", status: "done" });
  db.appendThreadItem(created.id, "tool", { name: "Bash", category: "shell", command: "npm test", exit_code: 1, output_text: "AssertionError: expected 1 to equal 2", status: "done" });

  const configured = await threads.configure(created.id, { engine: "claude-code", model: "claude-sonnet" });
  assert.equal(configured.thread.engine, "claude-code");
  assert.equal(configured.thread.model, "claude-sonnet");
  assert.equal(configured.thread.engine_session_ref, undefined);
  assert.equal(configured.thread.needs_context_handoff, true);
  assert.equal(compactCalled, 0);
  assert.equal(closeFinished, false);
  assert.deepEqual(order, ["codex:close:start"]);

  const sendPromise = threads.send(created.id, { text: "继续修复测试" });
  await new Promise((resolveWait) => setTimeout(resolveWait, 30));
  assert.deepEqual(order, ["codex:close:start"]);

  releaseClose();
  await sendPromise;
  await waitFor(() => threads.get(created.id).thread.status === "IDLE");

  assert.deepEqual(order, ["codex:close:start", "codex:close:end", "claude:open"]);
  assert.equal(receivedTurns.length, 1);
  assert.ok(receivedTurns[0]!.text.includes("[Work ledger]"));
  assert.ok(receivedTurns[0]!.text.includes("src/app.ts"));
  assert.ok(receivedTurns[0]!.text.includes("npm test"));
  assert.ok(receivedTurns[0]!.text.includes("AssertionError: expected 1 to equal 2"));
  assert.ok(receivedTurns[0]!.text.includes("[Current request]\n继续修复测试"));

  await threads.shutdown();
  db.close();
});

test("buildStructuredHandoff builds work ledger, retains recent 8 entries verbatim, condenses older turns, and saves full transcript artifact", async () => {
  const root = await makeRepo("handoff-ledger");
  writePipeline(root);
  await commitConfig(root);
  const { orchestrator, db } = makeOrchestrator(root);
  const thread = {
    id: "th-ledger", title: "Ledger", engine: "codex" as const, cwd: root, project_root: root,
    workspace_mode: "project" as const, base_commit: "", worker_id: "tw-ledger", status: "IDLE" as const,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  db.put("thread", thread.id, thread);

  db.appendThreadItem(thread.id, "tool", { name: "Edit", category: "edit", file_path: "src/first.ts", status: "done" });
  db.appendThreadItem(thread.id, "tool", { name: "Edit", category: "edit", file_path: "src/second.ts", status: "done" });
  db.appendThreadItem(thread.id, "tool", { name: "Edit", category: "edit", file_path: "src/first.ts", status: "done" });
  db.appendThreadItem(thread.id, "tool", { name: "Bash", category: "shell", command: "npm run typecheck", exit_code: 0, status: "done" });
  db.appendThreadItem(thread.id, "tool", { name: "Bash", category: "shell", command: "npm test", exit_code: 1, output_text: "FAIL test/a.test.ts", status: "done" });

  for (let i = 1; i <= 6; i++) {
    db.appendThreadItem(thread.id, "user", { text: `USER_${i}_` + "u".repeat(1200) });
    db.appendThreadItem(thread.id, "assistant", { text: `ASST_${i}_` + "a".repeat(1400) });
  }

  const handoff = await buildStructuredHandoff({ db, artifacts: orchestrator.artifacts, thread });
  assert.ok(handoff.promptPrefix.includes("[Work ledger]"));
  assert.ok(handoff.promptPrefix.includes("Edited files: src/second.ts, src/first.ts"));
  assert.ok(handoff.promptPrefix.includes("- `npm run typecheck` (exit 0)"));
  assert.ok(handoff.promptPrefix.includes("- `npm test` (exit 1) -> FAIL test/a.test.ts"));
  assert.ok(handoff.promptPrefix.length > 6000, "enriched handoff should exceed legacy 6000-char limit");
  assert.ok(handoff.promptPrefix.includes(`USER_6_${"u".repeat(1200)}`), "recent entries stay verbatim");
  assert.ok(handoff.promptPrefix.includes(`ASST_6_${"a".repeat(1400)}`), "recent assistant entries stay verbatim");
  assert.ok(handoff.promptPrefix.includes("USER_1_"), "older entries are still represented");
  assert.ok(!handoff.promptPrefix.includes(`USER_1_${"u".repeat(1200)}`), "older entries beyond recent 8 are condensed");
  assert.ok(handoff.artifactUri, "full transcript artifact should be persisted when condensed");

  const full = orchestrator.artifacts.get(handoff.artifactUri!, { limit: 500 }).text;
  assert.ok(full.includes(`USER_1_${"u".repeat(1200)}`), "artifact preserves full lossless transcript");

  db.close();
});

interface HoldingAdapterHooks {
  open?: () => Promise<void>;
  turns?: string[];
  responses?: Array<{ requestId: string; approved: boolean }>;
  sendTurn?: () => Promise<void>;
}

function makeHoldingAdapter(engine: EngineName, hooks: HoldingAdapterHooks = {}): { adapter: EngineAdapter; queues: Map<string, AsyncQueue<EngineEvent>> } {
  const queues = new Map<string, AsyncQueue<EngineEvent>>();
  const open = async (spec: SessionSpec): Promise<SessionHandle> => {
    await hooks.open?.();
    queues.set(spec.sessionId, new AsyncQueue<EngineEvent>());
    return { sessionId: spec.sessionId };
  };
  const adapter: EngineAdapter = {
    engine, capabilities: async () => ({}), open,
    resume: async (ref, spec) => open({ ...spec, engineSessionRef: ref }),
    sendTurn: async (_handle, input) => { hooks.turns?.push(input.text); await hooks.sendTurn?.(); return { accepted: true, delivery: "native" }; },
    steer: async () => ({ accepted: false, delivery: "queued" }),
    interrupt: async () => undefined,
    respond: async (_handle, requestId, decision) => { hooks.responses?.push({ requestId, approved: Boolean((decision as { approved?: boolean }).approved) }); },
    close: async (handle) => { queues.get(handle.sessionId)?.close(); },
    suspend: async (handle) => { queues.get(handle.sessionId)?.close(); },
    events: async function* (handle) { const queue = queues.get(handle.sessionId); if (queue) yield* queue; },
  };
  return { adapter, queues };
}

function makeThreadHarness(root: string, adapter: EngineAdapter, engine: EngineName) {
  const { orchestrator, db } = makeOrchestrator(root);
  const paths = {
    project: root, config: resolve(root, ".tomia"), runtime: resolve(root, ".tomia/runtime"),
    state: resolve(root, ".tomia/runtime/state.db"), artifacts: resolve(root, ".tomia/runtime/artifacts"),
    worktrees: resolve(root, ".tomia/runtime/worktrees"), logs: resolve(root, ".tomia/runtime/logs"),
    socket: resolve(root, ".tomia/runtime/tomiad.sock"),
  };
  const log = new Logger(paths.logs);
  const threads = new ThreadManager({ paths, db, log, config: loadConfig(root), adapters: new Map([[engine, adapter]]), artifacts: orchestrator.artifacts, approvals: orchestrator.approvals });
  const lifecycle = new ThreadLifecycleService({ paths, db, log, threads, artifacts: orchestrator.artifacts, isCollabRunning: () => false });
  return { threads, lifecycle, approvals: orchestrator.approvals, db };
}

test("a thread whose engine session is still opening counts as busy, so concurrent sends queue behind the first turn instead of starting a second one", async () => {
  const root = await makeRepo("startup-lock");
  writePipeline(root);
  await commitConfig(root);
  let releaseOpen!: () => void;
  const gate = new Promise<void>((resolveWait) => { releaseOpen = resolveWait; });
  const turns: string[] = [];
  const { adapter } = makeHoldingAdapter("codex", { open: () => gate, turns });
  const { threads, lifecycle, db } = makeThreadHarness(root, adapter, "codex");
  try {
    const created = await threads.create({ engine: "codex" });
    const first = threads.send(created.id, { text: "one" });
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    assert.equal(lifecycle.isBusy(created), true);
    await assert.rejects(lifecycle.deleteThread(created.id), /请先停止会话后再删除/);

    const second = threads.send(created.id, { text: "two" });
    releaseOpen();
    const [, secondResult] = await Promise.all([first, second]);
    assert.deepEqual(turns, ["one"]);
    assert.equal(secondResult.delivery, "queued");
    assert.equal(threads.get(created.id).thread.status, "RUNNING");
    assert.deepEqual(threads.get(created.id).queued_messages.map((item) => item.text), ["two"]);
  } finally {
    await threads.shutdown();
    db.close();
  }
});

test("interrupting, failing and archiving a thread cancel its pending approvals instead of leaving orphan PENDING records", async () => {
  const root = await makeRepo("orphan-approval");
  writePipeline(root);
  await commitConfig(root);
  const responses: Array<{ requestId: string; approved: boolean }> = [];
  const { adapter, queues } = makeHoldingAdapter("codex", { responses });
  const { threads, approvals, db } = makeThreadHarness(root, adapter, "codex");
  try {
    const created = await threads.create({ engine: "codex" });
    const engineQueue = () => queues.get(created.worker_id)!;
    const ask = async (requestId: string): Promise<void> => {
      engineQueue().push({ type: "question.asked", requestId, detail: { question: "Continue?" } });
      await waitFor(() => threads.get(created.id).thread.status === "WAITING_INPUT" && approvals.pending().length === 1);
    };

    await threads.send(created.id, { text: "go" });
    await ask("q-interrupt");
    await threads.interrupt(created.id);
    await waitFor(() => approvals.pending().length === 0);
    assert.deepEqual(responses, [{ requestId: "q-interrupt", approved: false }]);
    engineQueue().push({ type: "turn.completed", outcome: "interrupted" });
    await waitFor(() => threads.get(created.id).thread.status === "IDLE");

    await threads.send(created.id, { text: "again" });
    await ask("q-fail");
    engineQueue().push({ type: "turn.failed", kind: "engine_error", message: "boom" });
    await waitFor(() => threads.get(created.id).thread.status === "ERROR" && approvals.pending().length === 0);
    assert.equal(responses.length, 2);

    await threads.send(created.id, { text: "once more" });
    await ask("q-archive");
    await threads.archive(created.id);
    assert.deepEqual(approvals.pending(), []);
    assert.equal(threads.get(created.id).thread.status, "ARCHIVED");
    assert.deepEqual(responses.map((item) => item.approved), [false, false, false]);
  } finally {
    await threads.shutdown();
    db.close();
  }
});

test("a turn start the engine rejects fails the thread and releases it for retry, archive, or delete instead of leaving it running", async () => {
  const root = await makeRepo("turn-start-fail");
  writePipeline(root);
  await commitConfig(root);
  let attempts = 0;
  const { adapter, queues } = makeHoldingAdapter("codex", { sendTurn: async () => { attempts += 1; if (attempts !== 2) throw new Error("Codex RPC did not start"); } });
  const { threads, lifecycle, db } = makeThreadHarness(root, adapter, "codex");
  try {
    const retried = await threads.create({ engine: "codex" });
    await assert.rejects(threads.send(retried.id, { text: "one" }), /Codex RPC did not start/);
    const failed = threads.get(retried.id).thread;
    assert.equal(failed.status, "ERROR");
    assert.equal(failed.error, "Codex RPC did not start");
    assert.equal(threads.isStarting(retried.id), false);
    assert.equal(lifecycle.isBusy(failed), false);

    await threads.send(retried.id, { text: "two" });
    assert.equal(attempts, 2);
    assert.equal(threads.get(retried.id).thread.status, "RUNNING");
    queues.get(retried.worker_id)!.push({ type: "turn.completed", outcome: "done" });
    await waitFor(() => threads.get(retried.id).thread.status === "IDLE");

    const archived = await threads.create({ engine: "codex" });
    await assert.rejects(threads.send(archived.id, { text: "three" }), /Codex RPC did not start/);
    await threads.archive(archived.id);
    assert.equal(threads.get(archived.id).thread.status, "ARCHIVED");

    const deleted = await threads.create({ engine: "codex" });
    await assert.rejects(threads.send(deleted.id, { text: "four" }), /Codex RPC did not start/);
    assert.deepEqual(await lifecycle.deleteThread(deleted.id), { ok: true, id: deleted.id });
    assert.equal(attempts, 4);
  } finally {
    await threads.shutdown();
    db.close();
  }
});

test("a permission change made while the turn-end snapshot is running is kept instead of being overwritten by the stale thread record", async () => {
  const root = await makeRepo("turn-end-permission");
  writePipeline(root);
  await commitConfig(root);
  const { adapter, queues } = makeHoldingAdapter("codex");
  const { threads, db } = makeThreadHarness(root, adapter, "codex");
  try {
    const created = await threads.create({ engine: "codex" });
    await threads.send(created.id, { text: "go" });
    // 强制走回合结束快照：处理函数在保存线程记录之前会 await 一次 git
    (threads as unknown as { active: Map<string, { beforeTreeOid?: string }> }).active.get(created.id)!.beforeTreeOid = "0".repeat(40);
    queues.get(created.worker_id)!.push({ type: "turn.completed", outcome: "done" });
    await new Promise<void>((ready) => setImmediate(ready));
    threads.setPermissionMode(created.id, "auto");
    await waitFor(() => threads.get(created.id).thread.status === "IDLE");
    assert.equal(threads.get(created.id).thread.permission_mode, "auto");
    assert.equal(db.get<{ permission_mode?: string }>("worker", created.worker_id)?.permission_mode, "auto");
  } finally {
    await threads.shutdown();
    db.close();
  }
});

test("a turn that changes files records a turn snapshot in a project where .tomia/runtime is gitignored", async () => {
  const root = await makeRepo("turn-snapshot-flow");
  writePipeline(root);
  await commitConfig(root);
  const { adapter, queues } = makeHoldingAdapter("codex", { sendTurn: async () => { writeFileSync(resolve(root, "notes.txt"), "changed by engine\n"); } });
  const { threads, db } = makeThreadHarness(root, adapter, "codex");
  try {
    const created = await threads.create({ engine: "codex" });
    await threads.send(created.id, { text: "go" });
    queues.get(created.worker_id)!.push({ type: "message.delta", text: "done" });
    queues.get(created.worker_id)!.push({ type: "turn.completed", outcome: "done" });
    await waitFor(() => threads.get(created.id).thread.status === "IDLE");
    const assistant = threads.get(created.id).items.find((item) => item.kind === "assistant");
    const snapshot = (assistant?.data as { turn_snapshot?: { files: Array<{ path: string }> } } | undefined)?.turn_snapshot;
    assert.ok(snapshot);
    assert.deepEqual(snapshot.files.map((file) => file.path), ["notes.txt"]);
  } finally {
    await threads.shutdown();
    db.close();
  }
});
