import { test, after } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { AsyncQueue } from "../src/adapters/util.js";
import { Logger } from "../src/log.js";
import { loadConfig } from "../src/config.js";
import { ThreadManager } from "../src/threads.js";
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
