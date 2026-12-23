import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AsyncQueue } from "../src/adapters/util.js";
import { AntigravityAdapter, resolveAntigravityMode } from "../src/adapters/antigravity.js";
import { PiAdapter } from "../src/adapters/pi.js";
import { loadConfig } from "../src/config.js";
import { Logger } from "../src/log.js";
import { ThreadManager } from "../src/threads.js";
import { buildHotUpdatePatch, resolveNextModeReminder, resolveConfigureTarget } from "../src/thread-utils.js";
import type { EngineAdapter, EngineEvent, SessionSpec, ThreadRecord } from "../src/types.js";
import { cleanup, commitConfig, makeOrchestrator, makeRepo, waitFor, writePipeline } from "./helpers.js";

after(cleanup);

async function setup(hot: boolean) {
  const root = await makeRepo("mode-switch");
  writePipeline(root);
  await commitConfig(root);
  const { orchestrator, db } = makeOrchestrator(root);
  const queues = new Map<string, AsyncQueue<EngineEvent>>();
  const prompts: string[] = [];
  const specs: SessionSpec[] = [];
  const patches: unknown[] = [];
  let reject = false;
  const open = async (spec: SessionSpec) => {
    specs.push(spec);
    queues.set(spec.sessionId, new AsyncQueue<EngineEvent>());
    return { sessionId: spec.sessionId };
  };
  const adapter: EngineAdapter = {
    engine: "claude-code", capabilities: async () => ({}), open,
    resume: async (ref, spec) => open({ ...spec, engineSessionRef: ref }),
    updateConfig: async (_handle, patch) => { patches.push(patch); return hot; },
    sendTurn: async (handle, input) => {
      prompts.push(input.text);
      if (reject) return { accepted: false, reason: "test rejection" };
      const queue = queues.get(handle.sessionId)!;
      queue.push({ type: "session.opened", ref: "persistent-ref" });
      queue.push({ type: "message.completed", text: "ok" });
      queue.push({ type: "turn.completed", outcome: "done" });
      return { accepted: true };
    },
    steer: async () => ({ accepted: false }), interrupt: async () => {}, respond: async () => {},
    close: async (handle) => { queues.get(handle.sessionId)?.close(); },
    suspend: async (handle) => { queues.get(handle.sessionId)?.close(); },
    events: async function* (handle) { yield* queues.get(handle.sessionId)!; },
  };
  const paths = { project: root, config: resolve(root, ".tomia"), runtime: resolve(root, ".tomia/runtime"), state: resolve(root, ".tomia/runtime/state.db"), artifacts: resolve(root, ".tomia/runtime/artifacts"), worktrees: resolve(root, ".tomia/runtime/worktrees"), logs: resolve(root, ".tomia/runtime/logs"), socket: resolve(root, ".tomia/runtime/tomiad.sock") };
  const createManager = () => new ThreadManager({ paths, db, config: loadConfig(root), log: new Logger(paths.logs), artifacts: orchestrator.artifacts, approvals: orchestrator.approvals, adapters: new Map([["claude-code", adapter]]), idleSuspendMs: 1000 });
  return { root, paths, db, prompts, specs, patches, createManager, setReject: (value: boolean) => { reject = value; } };
}

for (const hot of [true, false]) test(`plan to code restores access and reminder with hot update=${hot}`, async () => {
  const ctx = await setup(hot);
  const threads = ctx.createManager();
  try {
    const thread = await threads.create({ engine: "claude-code", project_root: ctx.root, workspace_mode: "project", interaction_mode: "plan", model: "m1" });
    rmSync(resolve(ctx.paths.runtime, "tmp"), { recursive: true, force: true });
    await threads.send(thread.id, { text: "plan this" });
    await waitFor(() => threads.get(thread.id).thread.status === "IDLE");
    assert.match(ctx.prompts[0]!, /Mode: PLAN/);
    assert.equal(existsSync(resolve(ctx.paths.runtime, "tmp")), false, "planning must skip Git snapshot capture");
    const configured = await threads.configure(thread.id, { engine: "claude-code", interaction_mode: "code", model: "m1" });
    assert.equal(configured.thread.pending_mode_reminder, "code");
    assert.deepEqual(ctx.patches[0], { access: "write" });
    await threads.send(thread.id, { text: "implement" });
    await waitFor(() => threads.get(thread.id).thread.status === "IDLE");
    assert.match(ctx.prompts[1]!, /Read-only PLAN mode has ended/);
    assert.equal(threads.get(thread.id).thread.pending_mode_reminder, undefined);
    if (!hot) assert.equal(ctx.specs.at(-1)?.access, "write");
  } finally { await threads.shutdown(); ctx.db.close(); }
});

test("mode reminder survives manager restart and rejected delivery", async () => {
  const ctx = await setup(false);
  let threads = ctx.createManager();
  try {
    const created = await threads.create({ engine: "claude-code", interaction_mode: "plan", project_root: ctx.root, workspace_mode: "project" });
    await threads.send(created.id, { text: "plan" });
    await waitFor(() => threads.get(created.id).thread.status === "IDLE");
    await threads.configure(created.id, { engine: "claude-code", interaction_mode: "code" });
    await threads.shutdown();
    threads = ctx.createManager();
    ctx.setReject(true);
    await assert.rejects(threads.send(created.id, { text: "implement" }), /test rejection/);
    assert.equal(threads.get(created.id).thread.pending_mode_reminder, "code");
    ctx.setReject(false);
    await threads.send(created.id, { text: "retry" });
    await waitFor(() => threads.get(created.id).thread.status === "IDLE");
    assert.match(ctx.prompts.at(-1)!, /Mode: CODE/);
    assert.equal(threads.get(created.id).thread.pending_mode_reminder, undefined);
  } finally { await threads.shutdown(); ctx.db.close(); }
});

test("unchanged routed models are omitted from access patch and unbound workspaces remain read-only", () => {
  const thread = { engine: "pi", model: "provider/model", provider_source: "magpie", interaction_mode: "plan", workspace_mode: "none" } as ThreadRecord;
  const target = resolveConfigureTarget(thread, { engine: "pi", model: thread.model, provider_source: "magpie" }, "code");
  assert.deepEqual(buildHotUpdatePatch(thread, target), { canHotUpdate: true, patch: {} });
  assert.equal(resolveNextModeReminder({ prevMode: "plan", nextMode: "code", hasPriorContext: false }), undefined);
  assert.equal(resolveNextModeReminder({ prevMode: "plan", nextMode: "code", hasPriorContext: true }), "code");
});

test("Pi access transition with external MCP uses resume to register tools under the new access", async () => {
  const adapter = new PiAdapter();
  const handle = await adapter.open({ sessionId: "s1", cwd: process.cwd(), env: {}, access: "read_only", externalMcpServers: [{ name: "test", transport: "http", url: "http://127.0.0.1:1234", source: "test" }] } as SessionSpec);
  assert.equal(await adapter.updateConfig(handle, { access: "write" }), false);
  await adapter.close(handle);
});

test("Pi planning sessions register guarded write tools and can activate them after switching", async () => {
  const root = await makeRepo("pi-mode-tools");
  const agentDir = resolve(root, ".tomia/runtime/pi");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(resolve(agentDir, "models.json"), JSON.stringify({ providers: { fixture: { baseUrl: "http://127.0.0.1:1", api: "openai-completions", apiKey: "fixture", models: [{ id: "mock", name: "Mock", reasoning: false, input: ["text"], contextWindow: 10000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
  const adapter = new PiAdapter();
  const handle = await adapter.open({ sessionId: "s1", workerId: "w1", sandbox: "L0", cwd: root, env: { TOMIA_AGENT_DIR: agentDir, TOMIA_SESSION_DIR: resolve(agentDir, "sessions") }, role: "interactive", model: "fixture/mock", access: "read_only", systemPrompt: "test" });
  const internal = adapter as unknown as { states: Map<string, import("../src/adapters/pi.js").PiState>; start(state: import("../src/adapters/pi.js").PiState): Promise<void> };
  try {
    const state = internal.states.get(handle.sessionId)!;
    await internal.start(state);
    assert.ok(state.session!.getAllTools().some((tool) => tool.name === "write"));
    assert.ok(state.session!.getActiveToolNames().includes("ask_user"));
    assert.ok(!state.session!.getActiveToolNames().includes("write"));
    assert.equal(await adapter.updateConfig(handle, { access: "write" }), true);
    assert.ok(state.session!.getActiveToolNames().includes("write"));
    assert.ok(state.session!.getActiveToolNames().includes("bash"));
    assert.equal(await adapter.updateConfig(handle, { access: "read_only" }), true);
    assert.ok(!state.session!.getActiveToolNames().includes("edit"));
  } finally { await adapter.close(handle); }
});

test("Antigravity selects advertised mode IDs and switches the native mode back to coding", async () => {
  const modes = { currentModeId: "planning", availableModes: [{ id: "planning", name: "Plan" }, { id: "fast", name: "Fast" }] };
  assert.equal(resolveAntigravityMode(modes, "read_only"), "planning");
  assert.equal(resolveAntigravityMode(modes, "write"), "fast");
  assert.equal(resolveAntigravityMode(undefined, "read_only"), undefined);
  const requests: unknown[] = [];
  const state = { spec: { access: "read_only" }, modes, sessionId: "native", connection: { agent: { request: async (_method: unknown, params: unknown) => { requests.push(params); } } } };
  const adapter = new AntigravityAdapter();
  (adapter as unknown as { states: Map<string, unknown> }).states.set("s1", state);
  assert.equal(await adapter.updateConfig({ sessionId: "s1" }, { access: "write" }), true);
  assert.deepEqual(requests, [{ sessionId: "native", modeId: "fast" }]);
  assert.equal(state.spec.access, "write");
});
