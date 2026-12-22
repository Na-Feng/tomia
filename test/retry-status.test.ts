import { test, after } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { applyClaudeSdkMessage, type ClaudeMessageState } from "../src/adapters/claude-code.js";
import { applyCodexNotification } from "../src/adapters/codex.js";
import { applyPiEvent, type PiState } from "../src/adapters/pi.js";
import { applyAcpSessionUpdate, type AcpEventState } from "../src/adapters/acp-shared.js";
import { AsyncQueue } from "../src/adapters/util.js";
import { loadConfig } from "../src/config.js";
import { Logger } from "../src/log.js";
import { ThreadManager } from "../src/threads.js";
import {
  buildRetryInfoFromEvent, buildThreadModelKey, countTrailingModelErrors,
  formatLiveRetryStatus, normalizeRetryReason, type TurnPhasePayload,
} from "../src/turn-status.js";
import { applyDurableEvent, type StoreEventsHost } from "../src/ui/storeEvents.js";
import type { WorkbenchState } from "../src/ui/storeTypes.js";
import type { EngineAdapter, EngineEvent, SessionHandle, SessionSpec, ThreadItemRecord, ThreadRecord, TurnReceipt } from "../src/types.js";
import { cleanup, commitConfig, makeOrchestrator, makeRepo, waitFor, writePipeline } from "./helpers.js";

after(async () => { await cleanup(); });

async function drainEvents(queue: AsyncQueue<EngineEvent>): Promise<EngineEvent[]> {
  queue.close();
  const events: EngineEvent[] = [];
  for await (const event of queue) events.push(event);
  return events;
}

test("claude adapter maps api_retry and rate_limit_event with seconds/ms reset timestamps", async () => {
  const state: ClaudeMessageState = {
    text: "", costSeen: 0, resumed: false, streamedInMessage: false, toolNames: new Map(), events: new AsyncQueue<EngineEvent>(), compactWaiters: [],
  };
  const sdk = (value: unknown) => value as SDKMessage;
  applyClaudeSdkMessage(state, sdk({
    type: "system", subtype: "api_retry", attempt: 2, max_retries: 5, retry_delay_ms: 3500, error_status: 529, error: "overloaded",
  }));
  applyClaudeSdkMessage(state, sdk({
    type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1_800_000_000, rateLimitType: "five_hour" },
  }));
  const events = await drainEvents(state.events);
  assert.deepEqual(events[0], {
    type: "turn.retrying", attempt: 2, maxAttempts: 5, retryDelayMs: 3500, errorStatus: 529, message: "overloaded",
  });
  assert.deepEqual(events[1], {
    type: "rate_limited", resetAt: new Date(1_800_000_000 * 1000).toISOString(), message: "five_hour",
  });
});

test("pi adapter emits turn.retrying on auto_retry_start and waits when agent_end has willRetry=true", async () => {
  const state = { text: "", events: new AsyncQueue<EngineEvent>(), report: undefined, usage: { input: 0, output: 0, cacheRead: 0 } } as unknown as PiState;
  applyPiEvent(state, { type: "agent_start" });
  applyPiEvent(state, { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded" } });
  applyPiEvent(state, { type: "agent_end", willRetry: true });
  applyPiEvent(state, { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" });
  applyPiEvent(state, { type: "auto_retry_end", success: true, attempt: 1 });
  applyPiEvent(state, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } });
  applyPiEvent(state, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } });
  applyPiEvent(state, { type: "agent_end", willRetry: false });
  const events = await drainEvents(state.events);
  assert.ok(!events.some((event) => event.type === "turn.failed"), "should not fail prematurely when willRetry is true");
  assert.deepEqual(events[0], { type: "turn.retrying", attempt: 1, maxAttempts: 3, retryDelayMs: 2000, message: "529 overloaded" });
  assert.deepEqual(events[1], { type: "turn.status", phase: "thinking" });
  assert.deepEqual(events.at(-1), { type: "turn.completed", outcome: "done" });
});

test("codex adapter maps willRetry error notifications to incrementing turn.retrying attempts and resets on output", async () => {
  const state = { turnId: "t1", text: "", events: new AsyncQueue<EngineEvent>() };
  applyCodexNotification(state, "error", {
    willRetry: true,
    error: { message: "Upstream busy", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } },
  });
  applyCodexNotification(state, "error", {
    willRetry: true,
    error: { message: "Rate limited", codexErrorInfo: { httpStatusCode: 429 } },
  });
  applyCodexNotification(state, "item/agentMessage/delta", { delta: "recovered" });
  applyCodexNotification(state, "error", {
    willRetry: true,
    error: { message: "Later blip" },
  });
  applyCodexNotification(state, "error", {
    willRetry: false,
    error: { message: "Fatal auth error", additionalDetails: "invalid key" },
  });
  const events = await drainEvents(state.events);
  assert.deepEqual(events[0], { type: "turn.retrying", attempt: 1, errorStatus: 503, message: "Upstream busy" });
  assert.deepEqual(events[1], { type: "turn.retrying", attempt: 2, errorStatus: 429, message: "Rate limited" });
  assert.deepEqual(events[2], { type: "message.delta", text: "recovered" });
  assert.deepEqual(events[3], { type: "turn.retrying", attempt: 1, message: "Later blip" });
  assert.deepEqual(events[4], { type: "turn.failed", kind: "engine_error", message: "Fatal auth error (invalid key)" });
});

test("acp adapter maps retry notices to turn.retrying and ordinary notices to diagnostic", async () => {
  const state: AcpEventState = { text: "", costSeen: 0, toolNames: new Map(), events: new AsyncQueue<EngineEvent>() };
  applyAcpSessionUpdate(state, { sessionUpdate: "notice", severity: "warning", title: "Rate limit", detail: "Retrying in 4s (429)" });
  applyAcpSessionUpdate(state, { sessionUpdate: "notice", severity: "info", title: "Workspace indexed" });
  const events = await drainEvents(state.events);
  assert.deepEqual(events[0], { type: "turn.retrying", message: "Rate limit: Retrying in 4s (429)" });
  assert.deepEqual(events[1], { type: "diagnostic", level: "info", message: "Workspace indexed" });
});

test("turn-status helpers format retry countdowns, rate limits, and consecutive error streaks", () => {
  assert.equal(normalizeRetryReason("overloaded", 529), "HTTP 529 · 服务繁忙");
  const now = Date.parse("2026-12-17T00:00:00.000Z");
  const retry = buildRetryInfoFromEvent({ type: "turn.retrying", attempt: 2, maxAttempts: 3, retryDelayMs: 4200, errorStatus: 429, message: "rate_limit" }, now);
  assert.equal(retry.retry_at, "2026-12-17T00:00:04.200Z");
  const live = formatLiveRetryStatus({ phase: "retrying", retry }, now + 1000);
  assert.equal(live.title, "模型请求出错，4s 后进行第 2/3 次重试…");
  assert.equal(live.detail, "HTTP 429 · 请求频率受限");
  assert.equal(formatLiveRetryStatus({ phase: "retrying", retry }, now + 5000).title, "模型请求出错，正在进行第 2/3 次重试…");
  const limited = formatLiveRetryStatus({ phase: "rate_limited", retry: { retry_at: "2026-12-17T00:01:30.000Z", reason: "five_hour" } }, now);
  assert.equal(limited.title, "模型触发限流，预计 1分30秒 后恢复…");

  const keyA = buildThreadModelKey({ engine: "codex", provider_source: "native", model: "gpt-5" });
  const keyB = buildThreadModelKey({ engine: "claude-code", provider_source: "native", model: "claude-sonnet" });
  const row = (seq: number, kind: ThreadItemRecord["kind"], data: Record<string, unknown>): ThreadItemRecord => ({
    seq, thread_id: "th-1", kind, data, created_at: "2026-12-17T00:00:00Z",
  });
  assert.equal(countTrailingModelErrors([
    row(1, "notice", { kind: "error", model_key: keyA }),
    row(2, "user", { text: "retry" }),
    row(3, "notice", { kind: "error", model_key: keyA }),
  ], keyA), 2);
  assert.equal(countTrailingModelErrors([
    row(1, "notice", { kind: "error", model_key: keyA }),
    row(2, "assistant", { text: "ok", completed: true }),
    row(3, "notice", { kind: "error", model_key: keyA }),
  ], keyA), 1);
  assert.equal(countTrailingModelErrors([
    row(1, "notice", { kind: "error", model_key: keyA }),
    row(2, "notice", { kind: "configure", message: "switched" }),
  ], keyA), 0);
  assert.equal(countTrailingModelErrors([
    row(1, "notice", { kind: "error", model_key: keyA }),
  ], keyB), 0);
});

test("ThreadManager forwards retrying/rate_limited phases and records retry_attempts plus consecutive_errors on failure", async () => {
  const root = await makeRepo("retry-status-thread");
  writePipeline(root);
  await commitConfig(root);
  const { orchestrator, db } = makeOrchestrator(root);
  const paths = {
    project: root, config: resolve(root, ".tomia"), runtime: resolve(root, ".tomia/runtime"),
    state: resolve(root, ".tomia/runtime/state.db"), artifacts: resolve(root, ".tomia/runtime/artifacts"),
    worktrees: resolve(root, ".tomia/runtime/worktrees"), logs: resolve(root, ".tomia/runtime/logs"),
    socket: resolve(root, ".tomia/runtime/tomiad.sock"),
  };

  let turnCount = 0;
  const queues = new Map<string, AsyncQueue<EngineEvent>>();
  const adapter: EngineAdapter = {
    engine: "codex",
    capabilities: async () => ({ imageInput: true }),
    async open(spec: SessionSpec): Promise<SessionHandle> {
      const q = new AsyncQueue<EngineEvent>();
      queues.set(spec.sessionId, q);
      q.push({ type: "session.opened", ref: "codex-ref-1" });
      return { sessionId: spec.sessionId, engineSessionRef: "codex-ref-1" };
    },
    async resume(ref: string, spec: SessionSpec): Promise<SessionHandle> {
      const q = new AsyncQueue<EngineEvent>();
      queues.set(spec.sessionId, q);
      return { sessionId: spec.sessionId, engineSessionRef: ref };
    },
    async sendTurn(handle: SessionHandle): Promise<TurnReceipt> {
      turnCount += 1;
      const q = queues.get(handle.sessionId)!;
      if (turnCount === 1) {
        q.push({ type: "turn.retrying", attempt: 1, maxAttempts: 3, retryDelayMs: 1500, errorStatus: 529, message: "overloaded" });
        q.push({ type: "turn.retrying", attempt: 2, maxAttempts: 3, retryDelayMs: 3000, errorStatus: 529, message: "overloaded" });
        q.push({ type: "turn.failed", kind: "engine_error", message: "HTTP 529 overloaded" });
      } else if (turnCount === 2) {
        q.push({ type: "rate_limited", resetAt: "2026-12-17T00:05:00.000Z", message: "rate_limit" });
        q.push({ type: "turn.failed", kind: "engine_error", message: "HTTP 429 rate limited" });
      } else {
        q.push({ type: "message.completed", text: "succeeded" });
        q.push({ type: "turn.completed", outcome: "done" });
      }
      return { accepted: true, delivery: "native" };
    },
    async steer(): Promise<TurnReceipt> { return { accepted: false, delivery: "queued" }; },
    async interrupt(): Promise<void> { return undefined; },
    async respond(): Promise<void> { return undefined; },
    async suspend(handle: SessionHandle): Promise<void> { queues.get(handle.sessionId)?.close(); },
    async close(handle: SessionHandle): Promise<void> { queues.get(handle.sessionId)?.close(); queues.delete(handle.sessionId); },
    async *events(handle: SessionHandle): AsyncIterable<EngineEvent> {
      const q = queues.get(handle.sessionId);
      if (q) yield* q;
    },
  };

  const phases: TurnPhasePayload[] = [];
  const threads = new ThreadManager({
    paths, db, log: new Logger(paths.logs), config: loadConfig(root),
    adapters: new Map<string, EngineAdapter>([["codex", adapter]]),
    artifacts: orchestrator.artifacts, approvals: orchestrator.approvals,
    onPhase: (payload) => phases.push(payload),
  });

  const created = await threads.create({ engine: "codex", model: "gpt-5" });
  await threads.send(created.id, { text: "first attempt" });
  await waitFor(() => threads.get(created.id).thread.status === "ERROR");
  const firstErrors = threads.get(created.id).items.filter((row) => row.kind === "notice" && row.data.kind === "error");
  assert.equal(firstErrors.length, 1);
  assert.equal(firstErrors[0]!.data.retry_attempts, 2);
  assert.equal(firstErrors[0]!.data.consecutive_errors, 1);
  assert.ok(phases.some((p) => p.phase === "retrying" && p.retry?.attempt === 2 && p.retry?.max_attempts === 3 && p.retry?.error_status === 529));

  await threads.send(created.id, { text: "second attempt" });
  await waitFor(() => threads.get(created.id).items.filter((row) => row.kind === "notice" && row.data.kind === "error").length === 2);
  const secondErrors = threads.get(created.id).items.filter((row) => row.kind === "notice" && row.data.kind === "error");
  assert.equal(secondErrors[1]!.data.consecutive_errors, 2);
  assert.ok(phases.some((p) => p.phase === "rate_limited" && p.retry?.retry_at === "2026-12-17T00:05:00.000Z"));

  await threads.send(created.id, { text: "third attempt succeeds" });
  await waitFor(() => threads.get(created.id).thread.status === "IDLE");

  await threads.shutdown();
  db.close();
});

test("applyDurableEvent clears retrying live phase when an error notice arrives", () => {
  const thread: ThreadRecord = {
    id: "th-err", title: "Err", engine: "codex", workspace_mode: "project", cwd: "/repo",
    base_commit: "abc", worker_id: "w-1", status: "RUNNING", created_at: "2026-12-17T00:00:00Z", updated_at: "2026-12-17T00:00:00Z",
  };
  let state = {
    appliedSeq: 0,
    threads: [thread],
    itemsByThread: { "th-err": [] },
    liveDeltaByThread: {},
    livePhaseByThread: { "th-err": { phase: "retrying" as const, retry: { attempt: 2, max_attempts: 3 } } },
    liveThinkingByThread: {},
    liveToolOutputByKey: {},
    promptSuggestionByThread: {},
    streamStatsByThread: {},
    queuedByThread: {},
    activeThreadId: "th-err",
  } as unknown as WorkbenchState;
  const host: StoreEventsHost = {
    get state() { return state; },
    set: (partial) => { state = { ...state, ...partial }; },
    lastStreamActivityAt: 0,
    deltaQueue: new Map(),
    thinkingQueue: new Map(),
    toolOutputQueue: new Map(),
    pipeline: { scheduleEventRefresh: () => undefined },
    startStreamStats: () => undefined,
    clearStreamStats: () => undefined,
    loadThread: async () => undefined,
    refreshWorkspace: async () => undefined,
    startNewThreadDraft: () => undefined,
    threadsVersion: 0,
    scheduleThreadsRefresh: () => undefined,
    scheduleThreadReload: () => undefined,
  };
  applyDurableEvent(host, {
    seq: 1,
    ts: "2026-12-17T00:00:05Z",
    type: "thread.item",
    payload: {
      thread_id: "th-err",
      item: { seq: 5, thread_id: "th-err", kind: "notice", data: { kind: "error", message: "engine_error: 529", consecutive_errors: 2 }, created_at: "2026-12-17T00:00:05Z" },
    },
  });
  assert.equal(state.threads[0]!.status, "ERROR");
  assert.equal(state.livePhaseByThread["th-err"], undefined);
});

test("ThreadManager emits starting only on cold start and thinking on warm reuse", async () => {
  const root = await makeRepo("warm-reuse-phase");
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
  const adapter: EngineAdapter = {
    engine: "claude-code",
    capabilities: async () => ({ imageInput: true }),
    async open(spec: SessionSpec): Promise<SessionHandle> {
      const q = new AsyncQueue<EngineEvent>();
      queues.set(spec.sessionId, q);
      return { sessionId: spec.sessionId };
    },
    async resume(ref: string, spec: SessionSpec): Promise<SessionHandle> {
      const q = new AsyncQueue<EngineEvent>();
      queues.set(spec.sessionId, q);
      return { sessionId: spec.sessionId, engineSessionRef: ref };
    },
    async sendTurn(handle: SessionHandle): Promise<TurnReceipt> {
      const q = queues.get(handle.sessionId)!;
      q.push({ type: "session.opened", ref: "claude-ref-1" });
      q.push({ type: "message.completed", text: "ok" });
      q.push({ type: "turn.completed", outcome: "done" });
      return { accepted: true, delivery: "native" };
    },
    async steer(): Promise<TurnReceipt> { return { accepted: false, delivery: "queued" }; },
    async interrupt(): Promise<void> { return undefined; },
    async respond(): Promise<void> { return undefined; },
    async suspend(handle: SessionHandle): Promise<void> { queues.get(handle.sessionId)?.close(); },
    async close(handle: SessionHandle): Promise<void> { queues.get(handle.sessionId)?.close(); queues.delete(handle.sessionId); },
    async *events(handle: SessionHandle): AsyncIterable<EngineEvent> {
      const q = queues.get(handle.sessionId);
      if (q) yield* q;
    },
  };

  const phases: TurnPhasePayload[] = [];
  const runningPayloads: Array<Record<string, unknown>> = [];
  const unsub = db.onEvent((event) => {
    if (event.type === "thread.running") runningPayloads.push(event.payload);
  });
  const threads = new ThreadManager({
    paths, db, log: new Logger(paths.logs), config: loadConfig(root),
    adapters: new Map<string, EngineAdapter>([["claude-code", adapter]]),
    artifacts: orchestrator.artifacts, approvals: orchestrator.approvals,
    onPhase: (payload) => phases.push(payload),
    idleSuspendMs: 1000,
  });

  const created = await threads.create({ engine: "claude-code" });
  await threads.send(created.id, { text: "turn 1" });
  await waitFor(() => threads.get(created.id).thread.status === "IDLE");
  assert.equal(phases[0]?.phase, "starting");
  assert.equal(runningPayloads[0]?.cold_start, true);

  phases.length = 0;
  await threads.send(created.id, { text: "turn 2" });
  await waitFor(() => threads.get(created.id).thread.status === "IDLE");
  assert.equal(phases[0]?.phase, "thinking");
  assert.ok(!phases.some((p) => p.phase === "starting"));
  assert.equal(runningPayloads[1]?.cold_start, false);

  const reaped = await threads.reapIdleSessions(Date.now() + 2000);
  assert.equal(reaped, 1);
  phases.length = 0;
  await threads.send(created.id, { text: "turn 3 after suspend" });
  await waitFor(() => threads.get(created.id).thread.status === "IDLE");
  assert.equal(phases[0]?.phase, "starting");
  assert.equal(runningPayloads[2]?.cold_start, true);

  unsub();
  await threads.shutdown();
  db.close();
});

test("applyDurableEvent uses cold_start for thread.running and preserves thinking/generating_image phases", () => {
  const thread: ThreadRecord = {
    id: "th-run", title: "Run", engine: "claude-code", workspace_mode: "project", cwd: "/repo",
    base_commit: "abc", worker_id: "w-1", status: "IDLE", created_at: "2026-12-17T00:00:00Z", updated_at: "2026-12-17T00:00:00Z",
  };
  let state = {
    appliedSeq: 0,
    threads: [thread],
    itemsByThread: { "th-run": [] },
    liveDeltaByThread: {},
    livePhaseByThread: {},
    liveThinkingByThread: {},
    liveToolOutputByKey: {},
    promptSuggestionByThread: {},
    streamStatsByThread: {},
    queuedByThread: {},
    activeThreadId: "th-run",
  } as unknown as WorkbenchState;
  const host: StoreEventsHost = {
    get state() { return state; },
    set: (partial) => { state = { ...state, ...partial }; },
    lastStreamActivityAt: 0,
    deltaQueue: new Map(),
    thinkingQueue: new Map(),
    toolOutputQueue: new Map(),
    pipeline: { scheduleEventRefresh: () => undefined },
    startStreamStats: () => undefined,
    clearStreamStats: () => undefined,
    loadThread: async () => undefined,
    refreshWorkspace: async () => undefined,
    startNewThreadDraft: () => undefined,
    threadsVersion: 0,
    scheduleThreadsRefresh: () => undefined,
    scheduleThreadReload: () => undefined,
  };

  applyDurableEvent(host, { seq: 1, ts: "2026-12-17T00:00:01Z", type: "thread.running", payload: { thread_id: "th-run", cold_start: true } });
  assert.deepEqual(state.livePhaseByThread["th-run"], { phase: "starting" });

  state = { ...state, livePhaseByThread: { "th-run": { phase: "thinking" } } };
  applyDurableEvent(host, { seq: 2, ts: "2026-12-17T00:00:02Z", type: "thread.running", payload: { thread_id: "th-run", cold_start: true } });
  assert.deepEqual(state.livePhaseByThread["th-run"], { phase: "thinking" });

  state = { ...state, livePhaseByThread: {} };
  applyDurableEvent(host, { seq: 3, ts: "2026-12-17T00:00:03Z", type: "thread.running", payload: { thread_id: "th-run", cold_start: false } });
  assert.deepEqual(state.livePhaseByThread["th-run"], { phase: "thinking" });
});
