import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code.js";
import { AcpAdapter } from "../src/adapters/acp.js";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { AsyncQueue } from "../src/adapters/util.js";
import { loadConfig } from "../src/config.js";
import { Logger } from "../src/log.js";
import { ProcessSupervisor } from "../src/process-supervisor.js";
import { ThreadManager } from "../src/threads.js";
import { commandLineMatchesEngine, looksLikeEngineProcess } from "../src/task-utils.js";
import type { EngineAdapter, EngineEvent, SessionHandle, SessionSpec, TurnReceipt } from "../src/types.js";
import { cleanup, commitConfig, makeOrchestrator, makeRepo, waitFor, writePipeline } from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(label: string): string {
  const dir = resolve(process.cwd(), ".tmp", `robust-${label}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

const alive = (pid: number | undefined): boolean => { try { process.kill(pid!, 0); return true; } catch { return false; } };

function writeFakeAcpAgent(file: string, refuses: boolean): string {
  const reply = refuses
    ? ".on('line', (line) => { let message; try { message = JSON.parse(line); } catch { return; } if (message.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Not logged in' } }) + '\\n'); })"
    : "";
  writeFileSync(file, `import { createInterface } from 'node:readline';\ncreateInterface({ input: process.stdin })${reply};\nsetInterval(() => {}, 1000);\n`);
  return file;
}

after(async () => {
  for (const dir of tempDirs) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
  await cleanup();
});

test("ClaudeCodeAdapter pump EOF resets state.query, drains approvals, and emits process_exit", async () => {
  const adapter = new ClaudeCodeAdapter();
  const handle = await adapter.open({
    sessionId: "c-eof", workerId: "w-c", role: "interactive", cwd: process.cwd(),
    access: "write", sandbox: "L1", systemPrompt: "", env: {},
  });
  const state = (adapter as unknown as {
    states: Map<string, {
      query?: unknown;
      closing?: boolean;
      approvals: Map<string, (d: unknown) => void>;
      compactWaiters: Array<{ resolve: (v?: string) => void; reject: (e: Error) => void }>;
      events: AsyncQueue<EngineEvent>;
    }>;
    pump: (s: unknown, q: unknown) => Promise<void>;
  });
  const entry = state.states.get("c-eof")!;
  const fakeQuery = {
    close: () => undefined,
    [Symbol.asyncIterator]: async function* () {
      return;
    },
  };
  let approvalDecision: unknown;
  entry.query = fakeQuery;
  entry.closing = false;
  entry.approvals.set("a-1", (d) => { approvalDecision = d; });
  await state.pump(entry, fakeQuery);
  assert.equal(entry.query, undefined);
  assert.deepEqual(approvalDecision, { approved: false, reason: "Claude query stream closed" });
  entry.events.close();
  const events: EngineEvent[] = [];
  for await (const ev of entry.events) events.push(ev);
  assert.equal(events[0]?.type, "turn.failed");
  if (events[0]?.type === "turn.failed") assert.equal(events[0].kind, "process_exit");

  const handle2 = await adapter.open({
    sessionId: "c-suspend", workerId: "w-c2", role: "interactive", cwd: process.cwd(),
    access: "write", sandbox: "L1", systemPrompt: "", env: {},
  });
  const entry2 = state.states.get("c-suspend")!;
  let suspendDecision: unknown;
  entry2.approvals.set("a-2", (d) => { suspendDecision = d; });
  await adapter.suspend(handle2);
  assert.deepEqual(suspendDecision, { approved: false, reason: "Claude session suspended" });
  assert.equal(entry2.approvals.size, 0);
});

test("AcpAdapter drains pending approvals on suspend and close", async () => {
  const adapter = new AcpAdapter();
  const handle = await adapter.open({
    sessionId: "acp-drain", workerId: "w-a", role: "interactive", cwd: process.cwd(),
    access: "write", sandbox: "L1", systemPrompt: "", env: {},
  });
  const entry = (adapter as unknown as {
    states: Map<string, { approvals: Map<string, (d: unknown) => void>; turnActive: boolean }>;
  }).states.get("acp-drain")!;
  let decision: unknown;
  entry.turnActive = true;
  entry.approvals.set("perm-1", (d) => { decision = d; });
  await adapter.suspend(handle);
  assert.deepEqual(decision, { approved: false, reason: "ACP session suspended" });
  assert.equal(entry.turnActive, false);
  assert.equal(entry.approvals.size, 0);
});

test("AntigravityAdapter drains pending approvals and preserves engineSessionRef on suspend", async () => {
  const adapter = new AntigravityAdapter();
  const handle = await adapter.open({
    sessionId: "agy-drain", workerId: "w-g", role: "interactive", cwd: process.cwd(),
    access: "write", sandbox: "L1", systemPrompt: "", engineSessionRef: "agy-ref-keep", env: {},
  });
  const entry = (adapter as unknown as {
    states: Map<string, { approvals: Map<string, (d: unknown) => void>; turnActive: boolean; spec: { engineSessionRef?: string } }>;
  }).states.get("agy-drain")!;
  let decision: unknown;
  entry.turnActive = true;
  entry.approvals.set("agy-perm-1", (d) => { decision = d; });
  await adapter.suspend(handle);
  assert.deepEqual(decision, { approved: false, reason: "Antigravity session suspended" });
  assert.equal(entry.turnActive, false);
  assert.equal(entry.approvals.size, 0);
  assert.equal(entry.spec.engineSessionRef, "agy-ref-keep");
});

test("AcpAdapter tears down a failed agent handshake, so the next turn retries with a fresh process", async () => {
  const dir = makeTempDir("acp-handshake");
  const pids: number[] = [];
  const adapter = new AcpAdapter();
  const handle = await adapter.open({
    sessionId: "acp-retry", workerId: "w-a", role: "interactive", cwd: dir, access: "write", sandbox: "L1", systemPrompt: "",
    env: process.env as Record<string, string>, command: process.execPath, args: [writeFakeAcpAgent(resolve(dir, "refusing.mjs"), true)], onProcess: (pid) => { pids.push(pid); },
  });
  await assert.rejects(adapter.sendTurn(handle, { text: "hi", messageId: "m1" }), /Not logged in/);
  await waitFor(() => !alive(pids[0]));
  await assert.rejects(adapter.interrupt(handle), /ACP session not connected/);
  await assert.rejects(adapter.sendTurn(handle, { text: "hi", messageId: "m2" }), /Not logged in/);
  assert.equal(pids.length, 2);
  await adapter.close(handle);
  await waitFor(() => pids.every((pid) => !alive(pid)));
});

test("AcpAdapter and AntigravityAdapter abandon an agent that never answers the handshake", async () => {
  const dir = makeTempDir("acp-silent");
  const silent = writeFakeAcpAgent(resolve(dir, "silent.mjs"), false);
  const base = { workerId: "w-a", role: "interactive", cwd: dir, access: "write" as const, sandbox: "L1" as const, systemPrompt: "", env: process.env as Record<string, string> };
  const acp = new AcpAdapter(300);
  let acpPid: number | undefined;
  const acpHandle = await acp.open({ ...base, sessionId: "acp-silent", command: process.execPath, args: [silent], onProcess: (pid) => { acpPid = pid; } });
  await assert.rejects(acp.sendTurn(acpHandle, { text: "hi", messageId: "m1" }), /ACP agent handshake timed out after 300ms/);
  await waitFor(() => !alive(acpPid));
  await acp.close(acpHandle);

  // `node acp --disable-telemetry` 会把 cwd 下的 acp 文件当作入口脚本，用它充当不应答的 agent
  writeFileSync(resolve(dir, "acp"), readFileSync(silent));
  const agy = new AntigravityAdapter(300);
  let agyPid: number | undefined;
  const agyHandle = await agy.open({ ...base, sessionId: "agy-silent", command: process.execPath, onProcess: (pid) => { agyPid = pid; } });
  await assert.rejects(agy.sendTurn(agyHandle, { text: "hi", messageId: "m1" }), /Antigravity handshake timed out after 300ms/);
  await waitFor(() => !alive(agyPid));
  await agy.close(agyHandle);
});

test("ThreadManager.reapStalledTurns skips waiting turns, aborts stalled turns, and liveSnapshots returns active buffers", async () => {
  const root = await makeRepo("robust-stall");
  writePipeline(root);
  await commitConfig(root);
  const { orchestrator, db } = makeOrchestrator(root);
  const paths = {
    project: root, config: resolve(root, ".tomia"), runtime: resolve(root, ".tomia/runtime"),
    state: resolve(root, ".tomia/runtime/state.db"), artifacts: resolve(root, ".tomia/runtime/artifacts"),
    worktrees: resolve(root, ".tomia/runtime/worktrees"), logs: resolve(root, ".tomia/runtime/logs"),
    socket: resolve(root, ".tomia/runtime/tomiad.sock"),
  };

  const queues = new Map<string, AsyncQueue<EngineEvent>>();
  let closed = false;
  const adapter: EngineAdapter = {
    engine: "claude-code",
    capabilities: async () => ({ imageInput: true }),
    async open(spec: SessionSpec): Promise<SessionHandle> {
      queues.set(spec.sessionId, new AsyncQueue<EngineEvent>());
      return { sessionId: spec.sessionId };
    },
    async resume(ref: string, spec: SessionSpec): Promise<SessionHandle> {
      queues.set(spec.sessionId, new AsyncQueue<EngineEvent>());
      return { sessionId: spec.sessionId, engineSessionRef: ref };
    },
    async sendTurn(handle: SessionHandle): Promise<TurnReceipt> {
      const q = queues.get(handle.sessionId)!;
      q.push({ type: "reasoning.delta", text: "analyzing..." });
      q.push({ type: "message.delta", text: "partial reply" });
      return { accepted: true, delivery: "native" };
    },
    async steer(): Promise<TurnReceipt> { return { accepted: false, delivery: "queued" }; },
    async interrupt(): Promise<void> { return undefined; },
    async respond(): Promise<void> { return undefined; },
    async suspend(handle: SessionHandle): Promise<void> { queues.get(handle.sessionId)?.close(); },
    async close(handle: SessionHandle): Promise<void> { closed = true; queues.get(handle.sessionId)?.close(); queues.delete(handle.sessionId); },
    async *events(handle: SessionHandle): AsyncIterable<EngineEvent> {
      const q = queues.get(handle.sessionId);
      if (q) yield* q;
    },
  };

  const threads = new ThreadManager({
    paths, db, log: new Logger(paths.logs), config: loadConfig(root),
    adapters: new Map<string, EngineAdapter>([["claude-code", adapter]]),
    artifacts: orchestrator.artifacts, approvals: orchestrator.approvals,
  });

  const created = await threads.create({ engine: "claude-code" });
  await threads.send(created.id, { text: "hang forever" });
  await waitFor(() => Boolean(threads.liveSnapshots()[created.id]?.delta));
  const snap = threads.liveSnapshots()[created.id];
  assert.equal(snap?.delta, "partial reply");

  const reapedEarly = await threads.reapStalledTurns(Date.now(), 60_000);
  assert.equal(reapedEarly, 0);

  const reaped = await threads.reapStalledTurns(Date.now() + 120_000, 60_000);
  assert.equal(reaped, 1);
  assert.equal(closed, true);
  assert.equal(threads.get(created.id).thread.status, "ERROR");
  assert.ok(threads.get(created.id).items.some((item) => item.kind === "notice" && item.data.error_kind === "turn_stalled"));
  assert.equal(threads.liveSnapshots()[created.id], undefined);

  await threads.shutdown();
  db.close();
});

test("ProcessSupervisor.reapOrphans cleans stale tmp index files and skips non-matching/self PIDs", async () => {
  const runtimeDir = makeTempDir("orphan-sup");
  const tmpDir = resolve(runtimeDir, "tmp");
  mkdirSync(tmpDir, { recursive: true });
  const staleFile = resolve(tmpDir, "tomia-idx-stale");
  const freshFile = resolve(tmpDir, "tomia-idx-fresh");
  writeFileSync(staleFile, "stale");
  writeFileSync(freshFile, "fresh");
  const oldTime = new Date(Date.now() - 10 * 60_000);
  utimesSync(staleFile, oldTime, oldTime);

  const registryFile = resolve(runtimeDir, "managed-pids.json");
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: process.platform !== "win32", stdio: "ignore" });
  try {
    writeFileSync(registryFile, JSON.stringify([
      { pid: process.pid, command: "node", started_at: new Date().toISOString() },
      { pid: sleeper.pid, command: "definitely-not-node-binary", started_at: new Date().toISOString() },
    ]));
    const sup = new ProcessSupervisor();
    sup.setRegistryFile(registryFile);
    const result = sup.reapOrphans(tmpDir);
    assert.equal(result.reaped, 0);
    assert.equal(result.tmp_cleaned, 1);
    assert.equal(existsSync(staleFile), false);
    assert.equal(existsSync(freshFile), true);
    assert.doesNotThrow(() => process.kill(sleeper.pid!, 0));
  } finally {
    sleeper.kill("SIGKILL");
  }

  const regSup = new ProcessSupervisor();
  const regFile = resolve(runtimeDir, "reg-pids.json");
  regSup.setRegistryFile(regFile);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 20)"], { stdio: "ignore" });
  regSup.register(child, process.execPath);
  assert.equal(regSup.activeCount(), 1);
  await new Promise<void>((r) => child.once("close", () => r()));
  assert.equal(regSup.activeCount(), 0);
});

test("engine process matching is whole-word, ignores archived workers, and recover() tolerates stale worker pgids", async () => {
  assert.equal(commandLineMatchesEngine("node node_modules/@anthropic-ai/claude-code/cli.js", "claude-code"), true);
  assert.equal(commandLineMatchesEngine("claude", "claude-code"), true);
  assert.equal(commandLineMatchesEngine("Claude --version", "claude-code"), false);
  assert.equal(commandLineMatchesEngine("magpie serve", "antigravity"), false);
  assert.equal(commandLineMatchesEngine("agy acp", "antigravity"), true);
  assert.equal(commandLineMatchesEngine("pip install axios", "pi"), false);
  assert.equal(commandLineMatchesEngine("run --api-key=1", "pi"), false);
  assert.equal(commandLineMatchesEngine("node dist/pi-coding-agent/cli.js", "pi"), true);
  assert.equal(commandLineMatchesEngine("node xcodex.js", "codex"), false);
  assert.equal(commandLineMatchesEngine("node node_modules/@openai/codex/bin/codex.js", "codex"), true);

  const token = `tomia-probe-${Date.now().toString(36)}`;
  const spawnProbe = (): ChildProcess => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", token], { detached: process.platform !== "win32", stdio: "ignore" });
  const orphan = spawnProbe();
  const archivedWorkerProcess = spawnProbe();
  const root = await makeRepo("stale-pgid");
  writePipeline(root);
  const { orchestrator, db } = makeOrchestrator(root);
  try {
    await waitFor(() => looksLikeEngineProcess(orphan.pid!, token) && looksLikeEngineProcess(archivedWorkerProcess.pid!, token));
    assert.equal(looksLikeEngineProcess(2147483646, "codex"), false);
    const seed = (id: string, status: string, pgid: number): void => {
      db.put("worker", id, { id, run_id: "run-stale", role: "coder", engine: token, status, worktree: root, sandbox: "L1", read_only: false, permission_mode: "ask", compacted_count: 0, leases: {}, pgid });
    };
    seed("w-archived", "ARCHIVED", archivedWorkerProcess.pid!);
    seed("w-vanished", "RUNNING", 2147483646);
    seed("w-orphan", "RUNNING", orphan.pid!);
    assert.doesNotThrow(() => orchestrator.recover());
    await waitFor(() => !alive(orphan.pid));
    assert.equal(alive(archivedWorkerProcess.pid), true);
  } finally {
    for (const probe of [orphan, archivedWorkerProcess]) { try { probe.kill("SIGKILL"); } catch { /* already reaped */ } }
    await orchestrator.shutdown();
    db.close();
  }
});
