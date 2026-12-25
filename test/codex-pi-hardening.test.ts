import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { processSupervisor } from "../src/process-supervisor.js";
import { buildCodexResumeParams, CodexAdapter } from "../src/adapters/codex.js";
import { buildCodexPoolKey, CodexAppServerPool } from "../src/adapters/codex-pool.js";
import { PiProcessAdapter } from "../src/adapters/pi-process.js";
import { RpcProcess } from "../src/adapters/rpc.js";
import { askPiPermission, assertPiImageSupport, guardPiToolAccess, mapPiUsage, PiAdapter, type PiState } from "../src/adapters/pi.js";
import { createPiBashTool } from "../src/adapters/pi-shell.js";
import { preparePiMagpieAgentDir } from "../src/credentials.js";
import { AsyncQueue } from "../src/adapters/util.js";
import type { EngineEvent } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(label: string): string {
  const dir = resolve(process.cwd(), ".tmp", `hardening-${label}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

test("RpcProcess times out stuck requests and fails pending calls on exit code 0 once", async () => {
  const hang = processSupervisor.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], process.cwd(), {});
  let hangFailures = 0;
  const hangRpc = new RpcProcess(hang, async () => ({}), () => undefined, () => { hangFailures += 1; }, 50);
  try {
    await assert.rejects(() => hangRpc.request("initialize", {}), /RPC request timed out after 50ms: initialize/);
  } finally {
    hangRpc.close();
    await hangRpc.terminate("test_cleanup");
    if (hang.exitCode === null) hang.kill("SIGKILL");
  }
  assert.equal(hangFailures, 1);

  const cleanExit = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 40)"], { stdio: ["pipe", "pipe", "ignore"] });
  const errors: string[] = [];
  const cleanRpc = new RpcProcess(cleanExit, async () => ({}), () => undefined, (err) => errors.push(err.message), 5000);
  await assert.rejects(() => cleanRpc.request("thread/resume", {}), /RPC process exited: code=0, signal=null/);
  assert.equal(errors.length, 1);
  cleanRpc.close();
  assert.equal(errors.length, 1);
});

test("buildCodexResumeParams preserves MCP servers, model, approvalPolicy, and sandbox", () => {
  const params = buildCodexResumeParams({
    spec: {
      sessionId: "s-codex",
      workerId: "w-codex",
      role: "interactive",
      cwd: "/repo",
      model: "gpt-5",
      access: "write",
      sandbox: "L1",
      systemPrompt: "sys",
      engineSessionRef: "thread-abc",
      env: {},
      mcpUrl: "http://127.0.0.1:4000/mcp",
      externalMcpServers: [{ name: "docs", transport: "stdio", command: "npx", args: ["docs-mcp"], source: "user" }],
    },
  });
  assert.equal(params.threadId, "thread-abc");
  assert.equal(params.excludeTurns, true);
  assert.equal(params.model, "gpt-5");
  assert.equal(params.approvalPolicy, "on-request");
  assert.equal(params.sandbox, "workspace-write");
  assert.equal(params.baseInstructions, null);
  assert.equal(params.developerInstructions, "sys");
  const config = params.config as { mcp_servers?: Record<string, unknown> };
  assert.ok(config.mcp_servers?.docs);
  assert.ok(config.mcp_servers?.tomia);
});

test("CodexAdapter.suspend drains pending approvals and retains engineSessionRef", async () => {
  const adapter = new CodexAdapter();
  const handle = await adapter.open({
    sessionId: "s-codex-suspend",
    workerId: "w-1",
    role: "interactive",
    cwd: process.cwd(),
    access: "write",
    sandbox: "L1",
    systemPrompt: "",
    engineSessionRef: "ref-keep",
    env: {},
  });
  const state = (adapter as unknown as { states: Map<string, { approvals: Map<string, (d: unknown) => void>; spec: { engineSessionRef?: string }; ref?: string }> }).states.get(handle.sessionId)!;
  let resolvedDecision: unknown;
  state.approvals.set("req-1", (decision) => { resolvedDecision = decision; });
  await adapter.suspend(handle);
  assert.deepEqual(resolvedDecision, { approved: false, reason: "Session suspended" });
  assert.equal(state.approvals.size, 0);
  assert.equal(state.spec.engineSessionRef, "ref-keep");
});

test("PiAdapter reports permissionCallback, tracks incremental cost_usd, and guards tool access", async () => {
  const adapter = new PiAdapter();
  assert.equal((await adapter.capabilities()).permissionCallback, true);

  const usage = mapPiUsage(
    { input: 200, output: 100, cacheRead: 20, cacheWrite: 10, cost: 0.045 },
    { input: 100, output: 40, cacheRead: 10, cacheWrite: 0, cost: 0.015 },
    { tokens: 300, contextWindow: 128000, percent: 0.2 },
  );
  assert.ok(Math.abs((usage.cost_usd ?? 0) - 0.03) < 1e-9);
  assert.equal(usage.input_tokens, 120);

  const cwd = makeTempDir("pi-guard");
  assert.throws(() => guardPiToolAccess({ cwd, access: "read_only", role: "interactive" }, "write", { path: "a.txt" }), /Read-only/);
  assert.throws(() => guardPiToolAccess({ cwd, access: "read_only", role: "interactive" }, "bash", { command: "ls" }), /Read-only/);
  assert.doesNotThrow(() => guardPiToolAccess({ cwd, access: "read_only", role: "collab:deliverer" }, "bash", { command: "npm test" }));
  assert.throws(() => guardPiToolAccess({ cwd, access: "write", role: "interactive" }, "write", { path: "../escape.txt" }), /outside worker scope/);
  assert.throws(() => guardPiToolAccess({ cwd, access: "write", role: "interactive" }, "read", { path: `${process.env.HOME ?? "/root"}/.ssh/id_rsa` }));
  assert.doesNotThrow(() => guardPiToolAccess({ cwd, access: "write", role: "interactive" }, "write", { path: "src/ok.ts" }));
});

test("Pi askPiPermission and createPiBashTool guard enforce approval decisions", async () => {
  const state: PiState = {
    spec: { sessionId: "s-pi-perm", workerId: "w-1", role: "interactive", cwd: makeTempDir("pi-perm"), access: "write", sandbox: "L1", systemPrompt: "", env: {} },
    events: new AsyncQueue<EngineEvent>(),
    text: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    approvals: new Map(),
  };

  const allowPromise = askPiPermission(state, "tc-1", "Bash", { command: "echo hi" });
  const firstEvent = await (async () => {
    for await (const ev of state.events) return ev;
  })();
  assert.equal(firstEvent?.type, "approval.requested");
  state.approvals.get("tc-1")?.({ approved: true });
  await allowPromise;

  const denyPromise = askPiPermission(state, "tc-2", "Bash", { command: "rm -rf /" });
  state.approvals.get("tc-2")?.({ approved: false, reason: "Denied by test" });
  await assert.rejects(() => denyPromise, /Denied by test/);

  const guardedBash = createPiBashTool(state.spec.cwd, {}, async () => { throw new Error("blocked by guard"); });
  await assert.rejects(() => guardedBash.execute("tc-3", { command: "echo nope" }, undefined, undefined, {} as Parameters<typeof guardedBash.execute>[4]), /blocked by guard/);
});

test("PiAdapter updateConfig hot-swaps model when runtime resolves it and checks image capability", async () => {
  const adapter = new PiAdapter();
  const switched: string[] = [];
  const state = {
    spec: { sessionId: "s-pi-cfg", workerId: "w-1", role: "interactive", cwd: process.cwd(), access: "write" as const, sandbox: "L1" as const, systemPrompt: "", env: {}, model: "p/old" },
    events: new AsyncQueue<EngineEvent>(),
    text: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    approvals: new Map(),
    modelRuntime: {
      getModel: (provider: string, id: string) => (provider === "p" && id === "new" ? { provider, id, input: ["text", "image"] } : undefined),
    },
    session: {
      setModel: async (m: { id: string }) => { switched.push(m.id); },
      setThinkingLevel: () => undefined,
      setActiveToolsByName: () => undefined,
    },
  };
  (adapter as unknown as { states: Map<string, unknown> }).states.set("s-pi-cfg", state);
  assert.equal(await adapter.updateConfig!({ sessionId: "s-pi-cfg" }, { model: "p/new" }), true);
  assert.deepEqual(switched, ["new"]);
  assert.equal(state.spec.model, "p/new");
  assert.equal(await adapter.updateConfig!({ sessionId: "s-pi-cfg" }, { model: "p/missing" }), false);

  assert.throws(() => assertPiImageSupport({ model: { id: "text-only", input: ["text"] } }, "p/text-only"), /不支持图片输入/);
  assert.doesNotThrow(() => assertPiImageSupport({ model: { id: "vision", input: ["text", "image"] } }, "p/vision"));
});

test("preparePiMagpieAgentDir isolates models.json per sessionId", () => {
  const runtime = makeTempDir("pi-magpie-iso");
  const dirA = preparePiMagpieAgentDir(runtime, "http://127.0.0.1:3425", "claude-sonnet-4-5", runtime, undefined, "tw-a");
  const dirB = preparePiMagpieAgentDir(runtime, "http://127.0.0.1:3425", "gpt-5", runtime, { id: "gpt-5", label: "GPT-5", provider_id: "openai", source: "magpie", reasoning: true, reasoning_levels: ["low", "medium", "high"], supports_image: true, native_endpoints: ["/v1/responses"] }, "tw-b");
  assert.notEqual(dirA, dirB);
  const jsonA = JSON.parse(readFileSync(resolve(dirA, "models.json"), "utf8")) as { providers: Record<string, unknown> };
  const jsonB = JSON.parse(readFileSync(resolve(dirB, "models.json"), "utf8")) as { providers: Record<string, unknown> };
  assert.ok(jsonA.providers.magpie_anthropic);
  assert.ok(!jsonA.providers.magpie_responses);
  assert.ok(jsonB.providers.magpie_responses);
  assert.ok(!jsonB.providers.magpie_anthropic);
});

function spawnFakeCodexAppServer() {
  const script = `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { capabilities: {} } }) + "\\n");
      } else if (msg.method === "echo") {
        process.stdout.write(JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: msg.params.threadId, delta: msg.params.text } }) + "\\n");
        process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
      }
    });
  `;
  return processSupervisor.spawn(process.execPath, ["-e", script], process.cwd(), {});
}

test("CodexAppServerPool shares matching sessions, isolates different mcpToken, routes by threadId, and reaps idle", async () => {
  let spawnCount = 0;
  const pool = new CodexAppServerPool(() => { spawnCount += 1; return spawnFakeCodexAppServer(); });
  const baseSpec = {
    sessionId: "s1", workerId: "w1", role: "interactive", cwd: process.cwd(),
    access: "write" as const, sandbox: "L1" as const, systemPrompt: "", env: { CODEX_HOME: "/tmp/codex-a" },
    command: process.execPath,
  };
  const gotA: string[] = [];
  const gotB: string[] = [];
  const leaseA = await pool.acquire({ ...baseSpec, sessionId: "s1" }, {
    sessionId: "s1", onRequest: async () => ({}), onNotification: (_m, p) => gotA.push(String((p as { delta?: string }).delta ?? "")), onExit: () => undefined,
  });
  const leaseB = await pool.acquire({ ...baseSpec, sessionId: "s2" }, {
    sessionId: "s2", onRequest: async () => ({}), onNotification: (_m, p) => gotB.push(String((p as { delta?: string }).delta ?? "")), onExit: () => undefined,
  });
  assert.equal(spawnCount, 1);
  assert.equal(pool.size(), 1);
  leaseA.bindThread("thr-a");
  leaseB.bindThread("thr-b");
  await leaseA.entry.rpc.request("echo", { threadId: "thr-a", text: "alpha" });
  await leaseB.entry.rpc.request("echo", { threadId: "thr-b", text: "beta" });
  assert.deepEqual(gotA, ["alpha"]);
  assert.deepEqual(gotB, ["beta"]);

  const leaseC = await pool.acquire({ ...baseSpec, sessionId: "s3", mcpToken: "tok-unique" }, {
    sessionId: "s3", onRequest: async () => ({}), onNotification: () => undefined, onExit: () => undefined,
  });
  assert.equal(spawnCount, 2);
  assert.equal(pool.size(), 2);
  assert.notEqual(
    buildCodexPoolKey(baseSpec, process.execPath, ["app-server", "--stdio"]),
    buildCodexPoolKey({ ...baseSpec, mcpToken: "tok-unique" }, process.execPath, ["app-server", "--stdio"]),
  );

  leaseA.release("thr-a");
  leaseB.release("thr-b");
  leaseC.release();
  assert.equal(await pool.reapIdle(Date.now(), 60_000), 0);
  assert.equal(await pool.reapIdle(Date.now() + 120_000, 60_000), 2);
  assert.equal(pool.size(), 0);
  await pool.shutdown();
});

test("CodexAppServerPool broadcasts onExit when a pooled app-server crashes", async () => {
  const pool = new CodexAppServerPool(() => spawnFakeCodexAppServer());
  const spec = {
    sessionId: "s-crash", workerId: "w-1", role: "interactive", cwd: process.cwd(),
    access: "write" as const, sandbox: "L1" as const, systemPrompt: "", env: {}, command: process.execPath,
  };
  let exitMsg = "";
  const exitPromise = new Promise<void>((resolveExit) => {
    void pool.acquire(spec, {
      sessionId: "s-crash", onRequest: async () => ({}), onNotification: () => undefined,
      onExit: (err) => { exitMsg = err.message; resolveExit(); },
    }).then((lease) => {
      lease.entry.child.kill("SIGKILL");
    });
  });
  await exitPromise;
  assert.match(exitMsg, /RPC process exited/);
  assert.equal(pool.size(), 0);
  await pool.shutdown();
});

test("PiProcessAdapter runs Pi out-of-process, enforces sandbox guard, and isolates worker crashes", async () => {
  const adapter = new PiProcessAdapter();
  const caps = await adapter.capabilities();
  assert.equal(caps.outOfProcess, true);
  assert.equal(caps.permissionCallback, true);

  await assert.rejects(() => adapter.open({
    sessionId: "pi-l2", workerId: "w-l2", role: "interactive", cwd: process.cwd(),
    access: "write", sandbox: "L2", systemPrompt: "", env: {},
  }), /sandbox L2 is not enforceable/);

  const agentDir = makeTempDir("pi-worker-agent");
  const cwd = makeTempDir("pi-worker-cwd");
  const handle = await adapter.open({
    sessionId: "pi-worker-1", workerId: "w-pw", role: "interactive", cwd,
    access: "write", sandbox: "L1", systemPrompt: "test", env: { TOMIA_AGENT_DIR: agentDir },
    model: "missing/model",
  });
  assert.equal(handle.sessionId, "pi-worker-1");
  assert.equal(await adapter.updateConfig(handle, { model: "missing/other" }), true);
  await assert.rejects(() => adapter.sendTurn(handle, { text: "hi", messageId: "m1" }), /Pi model not found/);

  const workerState = (adapter as unknown as { states: Map<string, { child: { kill: (sig: NodeJS.Signals) => void } }> }).states.get("pi-worker-1")!;
  const eventPromise = (async () => {
    for await (const ev of adapter.events(handle)) {
      if (ev.type === "turn.failed") return ev;
    }
    return undefined;
  })();
  workerState.child.kill("SIGKILL");
  const failedEvent = await eventPromise;
  assert.equal(failedEvent?.type, "turn.failed");
  if (failedEvent?.type === "turn.failed") assert.equal(failedEvent.kind, "process_exit");
  await adapter.close(handle);
});
