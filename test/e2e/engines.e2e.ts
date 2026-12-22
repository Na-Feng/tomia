import { test, after } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { CodexAdapter } from "../../src/adapters/codex.js";
import { ClaudeCodeAdapter } from "../../src/adapters/claude-code.js";
import { AntigravityAdapter } from "../../src/adapters/antigravity.js";
import { PiProcessAdapter } from "../../src/adapters/pi-process.js";
import { findSystemBinary } from "../../src/adapters/engine-binaries.js";
import { resolveAgyBinary } from "../../src/adapters/acp-shared.js";
import { applyMagpieRouting, bootstrapEngineConfig } from "../../src/credentials.js";
import { probeMagpie, resolveMagpieBaseUrl, resolveMagpieConfigDir } from "../../src/discovery.js";
import type { DiscoveredModel, EngineAdapter, EngineEvent, EngineName, SessionHandle, SessionSpec } from "../../src/types.js";
import { cleanup, makeRepo } from "../helpers.js";

const E2E_MODEL = "group/one";

after(async () => { await cleanup(); });

async function requireMagpieGroupOne(): Promise<{ baseUrl: string; model: DiscoveredModel } | undefined> {
  const dir = resolveMagpieConfigDir();
  const baseUrl = resolveMagpieBaseUrl(dir);
  const snap = await probeMagpie(baseUrl, dir);
  if (snap.status !== "online") return undefined;
  const model = snap.models.find((item) => item.id === E2E_MODEL);
  return model ? { baseUrl: snap.base_url, model } : undefined;
}

function collectTurn(adapter: EngineAdapter, handle: SessionHandle, timeoutMs = 90_000) {
  let text = "";
  let ref: string | undefined;
  let turnStarted = 0;
  let failed: string | undefined;
  let outcome: string | undefined;
  let usageReported = false;
  const done = new Promise<void>((resolveDone, rejectDone) => {
    const timer = setTimeout(() => rejectDone(new Error(`E2E turn timed out after ${timeoutMs}ms (text=${text.slice(0, 120)})`)), timeoutMs);
    timer.unref();
    void (async () => {
      try {
        for await (const event of adapter.events(handle)) {
          await handleEvent(event);
          if (event.type === "turn.completed" || event.type === "turn.failed") {
            clearTimeout(timer);
            resolveDone();
            return;
          }
        }
        clearTimeout(timer);
        resolveDone();
      } catch (error) {
        clearTimeout(timer);
        rejectDone(error);
      }
    })();
    async function handleEvent(event: EngineEvent): Promise<void> {
      if (event.type === "session.opened") ref = event.ref;
      if (event.type === "turn.started") turnStarted += 1;
      if (event.type === "message.delta") text += event.text;
      if (event.type === "message.completed" && event.text) text = event.text;
      if (event.type === "usage.reported") usageReported = true;
      if (event.type === "turn.failed") failed = `${event.kind}: ${event.message}`;
      if (event.type === "turn.completed") outcome = event.outcome;
      if (event.type === "approval.requested" || event.type === "question.asked") {
        await adapter.respond(handle, event.requestId, { approved: false, reason: "E2E read-only test" });
      }
    }
  });
  return {
    wait: async () => { await done; return { text, ref, turnStarted, failed, outcome, usageReported }; },
  };
}

function makeMagpieSpec(
  engine: EngineName,
  sessionId: string,
  runtime: string,
  cwd: string,
  magpie: { baseUrl: string; model: DiscoveredModel },
): SessionSpec {
  const homes = bootstrapEngineConfig(runtime);
  const baseEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? homedir(),
    ...(engine === "claude-code" ? { CLAUDE_CONFIG_DIR: homes.claude } : {}),
    ...(engine === "codex" ? { CODEX_HOME: homes.codex } : {}),
    ...(engine === "pi" ? { TOMIA_AGENT_DIR: homes.pi, TOMIA_SESSION_DIR: resolve(runtime, "pi-sessions", sessionId) } : {}),
  };
  const routed = applyMagpieRouting({
    runtime, engine, baseUrl: magpie.baseUrl, model: E2E_MODEL, env: baseEnv, discoveredModel: magpie.model, sessionId,
  });
  return {
    sessionId, workerId: sessionId, role: "interactive", cwd, access: "read_only", sandbox: "L1",
    providerSource: "magpie", magpieBaseUrl: magpie.baseUrl,
    ...(routed.model ? { model: routed.model } : {}),
    systemPrompt: "You are in a minimal automated smoke test. Reply concisely.",
    env: routed.env,
  };
}

test("E2E real Codex (Magpie group/one): shared app-server pool reuse, suspend/resume, and bogus resume rejection", async (t) => {
  if (!findSystemBinary("codex")) { t.skip("codex CLI not installed"); return; }
  const magpie = await requireMagpieGroupOne();
  if (!magpie) { t.skip("Magpie online with group/one is required for E2E"); return; }
  const root = await makeRepo("e2e-codex");
  const runtime = resolve(root, ".tomia/runtime");
  const adapter = new CodexAdapter();
  try {
    const spec1 = makeMagpieSpec("codex", "e2e-codex-1", runtime, root, magpie);
    const spec2 = makeMagpieSpec("codex", "e2e-codex-2", runtime, root, magpie);
    const h1 = await adapter.open(spec1);
    const h2 = await adapter.open(spec2);
    const wait1 = (async () => {
      let text = ""; let ref: string | undefined; let failed: string | undefined;
      for await (const ev of adapter.events(h1)) {
        if (ev.type === "session.opened") ref = ev.ref;
        if (ev.type === "message.delta") text += ev.text;
        if (ev.type === "message.completed" && ev.text) text = ev.text;
        if (ev.type === "turn.failed") { failed = `${ev.kind}: ${ev.message}`; break; }
        if (ev.type === "turn.completed") break;
      }
      return { text, ref, failed };
    })();
    const wait2 = (async () => {
      let text = ""; let failed: string | undefined;
      for await (const ev of adapter.events(h2)) {
        if (ev.type === "message.delta") text += ev.text;
        if (ev.type === "message.completed" && ev.text) text = ev.text;
        if (ev.type === "turn.failed") { failed = `${ev.kind}: ${ev.message}`; break; }
        if (ev.type === "turn.completed") break;
      }
      return { text, failed };
    })();
    await Promise.all([
      adapter.sendTurn(h1, { text: "Reply with exactly: OK1", messageId: "m1" }),
      adapter.sendTurn(h2, { text: "Reply with exactly: OK2", messageId: "m2" }),
    ]);
    assert.equal(adapter.poolSize(), 1, "two sessions with identical Magpie config must share one codex app-server");
    const [r1, r2] = await Promise.all([wait1, wait2]);
    assert.equal(r1.failed, undefined, r1.failed);
    assert.equal(r2.failed, undefined, r2.failed);
    assert.match(r1.text, /OK1/i);
    assert.match(r2.text, /OK2/i);
    assert.ok(r1.ref, "codex must emit session.opened ref");

    await adapter.suspend(h1);
    const resumed = await adapter.resume(r1.ref!, spec1);
    const waitResume = collectTurn(adapter, resumed);
    await adapter.sendTurn(resumed, { text: "Reply with exactly: OK3", messageId: "m3" });
    const r3 = await waitResume.wait();
    assert.equal(r3.failed, undefined, r3.failed);
    assert.match(r3.text, /OK3/i);
    await adapter.close(resumed);
    await adapter.close(h2);

    await assert.rejects(
      () => adapter.resume("nonexistent-codex-thread-id-e2e", makeMagpieSpec("codex", "e2e-codex-bad", runtime, root, magpie)),
      /./,
    );
  } finally {
    await adapter.shutdownPool();
  }
});

test("E2E real Claude Code (Magpie group/one): cold start and warm second turn", async (t) => {
  if (!findSystemBinary("claude")) { t.skip("claude CLI not installed"); return; }
  const magpie = await requireMagpieGroupOne();
  if (!magpie) { t.skip("Magpie online with group/one is required for E2E"); return; }
  const root = await makeRepo("e2e-claude");
  const runtime = resolve(root, ".tomia/runtime");
  const adapter = new ClaudeCodeAdapter();
  const handle = await adapter.open(makeMagpieSpec("claude-code", "e2e-claude-1", runtime, root, magpie));
  try {
    let sawOpened = false; let sawWarmStart = false; let turnCount = 0; let lastText = ""; let failed: string | undefined;
    const reader = (async () => {
      for await (const ev of adapter.events(handle)) {
        if (ev.type === "session.opened") sawOpened = true;
        if (ev.type === "turn.started" && turnCount >= 1) sawWarmStart = true;
        if (ev.type === "message.delta") lastText += ev.text;
        if (ev.type === "message.completed" && ev.text) lastText = ev.text;
        if (ev.type === "turn.failed") { failed = `${ev.kind}: ${ev.message}`; break; }
        if (ev.type === "turn.completed") {
          turnCount += 1;
          if (turnCount >= 2) break;
        }
      }
    })();
    await adapter.sendTurn(handle, { text: "Reply with exactly: OK1", messageId: "cm-1" });
    const deadline = Date.now() + 90_000;
    while (turnCount < 1 && !failed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    if (failed) assert.fail(`Claude turn 1 failed: ${failed}`);
    assert.ok(sawOpened, "Claude cold start must emit session.opened");
    lastText = "";
    await adapter.sendTurn(handle, { text: "Reply with exactly: OK2", messageId: "cm-2" });
    await reader;
    assert.equal(failed, undefined, failed);
    assert.equal(sawWarmStart, true, "Claude warm turn must emit turn.started");
    assert.match(lastText, /OK2/i);
  } finally {
    await adapter.close(handle);
  }
});

test("E2E real PiProcessAdapter (Magpie group/one): isolated worker minimal turn and usage report", async (t) => {
  const magpie = await requireMagpieGroupOne();
  if (!magpie) { t.skip("Magpie online with group/one is required for E2E"); return; }
  const root = await makeRepo("e2e-pi");
  const runtime = resolve(root, ".tomia/runtime");
  const adapter = new PiProcessAdapter();
  const handle = await adapter.open(makeMagpieSpec("pi", "e2e-pi-1", runtime, root, magpie));
  try {
    const turn = collectTurn(adapter, handle, 90_000);
    await adapter.sendTurn(handle, { text: "Reply with exactly: OK", messageId: "pm-1" });
    const res = await turn.wait();
    assert.equal(res.failed, undefined, res.failed);
    assert.match(res.text, /OK/i);
    assert.ok(res.ref, "pi worker must emit session.opened ref");
    assert.equal(res.usageReported, true, "pi worker must emit usage.reported");
  } finally {
    await adapter.close(handle);
  }
});

test("E2E real Antigravity (agy acp): skipped unless TOMIA_E2E_ALLOW_NATIVE_AGY=1", async (t) => {
  if (process.env.TOMIA_E2E_ALLOW_NATIVE_AGY !== "1") {
    t.skip("Antigravity is native-only and cannot route through Magpie group/one; set TOMIA_E2E_ALLOW_NATIVE_AGY=1 to opt in");
    return;
  }
  let binary: string | undefined;
  try { binary = resolveAgyBinary(undefined, homedir()); } catch { binary = undefined; }
  if (!binary) { t.skip("agy CLI not installed"); return; }
  const root = await makeRepo("e2e-agy");
  const adapter = new AntigravityAdapter();
  const handle = await adapter.open({
    sessionId: "e2e-agy-1", workerId: "e2e-agy-1", role: "interactive", cwd: root,
    access: "read_only", sandbox: "L1", systemPrompt: "You are in a minimal automated smoke test. Reply concisely.",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? homedir() },
  });
  try {
    const turn = collectTurn(adapter, handle, 90_000);
    await adapter.sendTurn(handle, { text: "Reply with exactly: OK", messageId: "am-1" });
    const res = await turn.wait();
    assert.equal(res.failed, undefined, res.failed);
    assert.match(res.text, /OK/i);
    assert.ok(res.ref);
    await adapter.suspend(handle);
  } finally {
    await adapter.close(handle);
  }
});
