import { test } from "node:test";
import assert from "node:assert/strict";
import { createAdapters } from "../src/adapters/registry.js";
import { AcpAdapter, mapAcpUsage } from "../src/adapters/acp.js";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { applyPiEvent, mapPiUsage, PiAdapter, type PiState } from "../src/adapters/pi.js";
import { applyClaudeSdkMessage, buildClaudeAccessOptions, claudeContextUsage, ClaudeCodeAdapter, extractPostCompactSummary, formatClaudeCompactCommand, handleClaudeCanUseTool, type ClaudeMessageState } from "../src/adapters/claude-code.js";
import { applyCodexNotification, CodexAdapter, handleCodexServerRequest } from "../src/adapters/codex.js";
import { compareSemver, ENGINE_MIN_VERSIONS, engineInstallHint, findSystemBinary, isVersionCompatible, parseSemver, resolveClaudeBinary, resolveCodexBinary } from "../src/adapters/engine-binaries.js";
import { prepareSpawnCommand } from "../src/platform.js";
import { resolveInitialDraftModel } from "../src/ui/storeTypes.js";
import { ACP_CLIENT_CAPABILITIES, applyAcpSessionUpdate, handleAcpElicitation, type AcpEventState } from "../src/adapters/acp-shared.js";
import { buildPiAskUserTool } from "../src/adapters/pi.js";
import {
  buildElicitationResponse, normalizeElicitationToQuestion, normalizeGenericQuestion,
} from "../src/adapters/question-shared.js";
import type { CreateElicitationRequest } from "@agentclientprotocol/sdk";
import type { NormalizedQuestionAnswer, NormalizedQuestionDetail } from "../src/types.js";
import { mapCodexTokenUsage } from "../src/adapters/codex.js";
import { AsyncQueue } from "../src/adapters/util.js";
import type { EngineEvent } from "../src/types.js";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

test("all engine adapters report capabilities without model calls", async () => {
  const adapters = createAdapters();
  for (const name of ["claude-code", "pi", "acp", "antigravity"]) {
    const adapter = adapters.get(name);
    assert.ok(adapter);
    const capabilities = await adapter.capabilities();
    assert.equal(typeof capabilities.resume, "boolean");
    assert.equal(typeof capabilities.interrupt, "boolean");
  }
  const agy = await adapters.get("antigravity")?.capabilities();
  assert.equal(agy?.structuredOutput, false);
  assert.equal(agy?.nativeSandbox, true);
  assert.equal(agy?.imageInput, true);
  const codex = await adapters.get("codex")?.capabilities();
  assert.ok(codex);
  assert.equal(codex.resume, true);
  assert.equal(codex.tested_version, "codex-cli 0.172.0");
  if (codex.detected_version !== undefined) assert.equal(typeof codex.detected_version, "string");
});

test("adapters map official context occupancy fields into usage", () => {
  const acp = mapAcpUsage({ sessionUpdate: "usage_update", used: 42100, size: 200000, cost: { amount: 1.5, currency: "USD" } }, 1.2);
  assert.equal(acp.costSeen, 1.5);
  assert.ok(Math.abs((acp.usage.cost_usd ?? 0) - 0.3) < 1e-9);
  assert.equal(acp.usage.context_tokens, 42100);
  assert.equal(acp.usage.context_window, 200000);
  assert.equal(mapAcpUsage({ sessionUpdate: "usage_update", used: 1, size: 2 }, 0.5).costSeen, 0.5);

  const pi = mapPiUsage({ input: 300, output: 80, cacheRead: 20 }, { input: 100, output: 30, cacheRead: 0 }, { tokens: 5000, contextWindow: 128000, percent: 3.9 });
  assert.deepEqual(pi, { input_tokens: 220, output_tokens: 50, cached_input_tokens: 20, cost_usd: 0, context_tokens: 5000, context_window: 128000 });
  const piUnknown = mapPiUsage({ input: 1, output: 1, cacheRead: 0 }, { input: 0, output: 0, cacheRead: 0 }, { tokens: null, contextWindow: 128000, percent: null });
  assert.equal(piUnknown.context_tokens, undefined);
  assert.equal(piUnknown.context_window, undefined);

  const modelUsage = { "claude-sonnet-4-5": { contextWindow: 200000 } } as unknown as Parameters<typeof claudeContextUsage>[1];
  const last = { model: "claude-sonnet-4-5", usage: { input_tokens: 10, cache_read_input_tokens: 30000, cache_creation_input_tokens: 2000, output_tokens: 500 } } as unknown as Parameters<typeof claudeContextUsage>[0];
  assert.deepEqual(claudeContextUsage(last, modelUsage), { context_tokens: 32510, context_window: 200000 });
  assert.deepEqual(claudeContextUsage(undefined, {} as Parameters<typeof claudeContextUsage>[1]), {});

  const codex = mapCodexTokenUsage({
    total: { totalTokens: 90000, inputTokens: 80000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 10000, reasoningOutputTokens: 0 },
    last: { totalTokens: 31000, inputTokens: 30000, cachedInputTokens: 12000, cacheWriteInputTokens: 0, outputTokens: 1000, reasoningOutputTokens: 200 },
    modelContextWindow: 272000,
  });
  assert.deepEqual(codex, { input_tokens: 30000, output_tokens: 1000, cached_input_tokens: 12000, context_tokens: 31000, context_window: 272000 });
  assert.equal(mapCodexTokenUsage({ last: { totalTokens: 5, inputTokens: 4, outputTokens: 1 }, modelContextWindow: null }).context_window, undefined);
});


async function drainEvents(queue: AsyncQueue<EngineEvent>): Promise<EngineEvent[]> {
  queue.close();
  const events: EngineEvent[] = [];
  for await (const event of queue) events.push(event);
  return events;
}

test("claude sdk messages stream deltas once and close tool calls by tool_use id", async () => {
  const state: ClaudeMessageState = {
    text: "", costSeen: 0, resumed: false, streamedInMessage: false, toolNames: new Map(), events: new AsyncQueue<EngineEvent>(), compactWaiters: [],
  };
  const sdk = (value: unknown) => value as SDKMessage;
  applyClaudeSdkMessage(state, sdk({
    type: "stream_event", parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
  }));
  applyClaudeSdkMessage(state, sdk({
    type: "assistant", parent_tool_use_id: null,
    message: {
      model: "claude-test", usage: { input_tokens: 10, output_tokens: 5 },
      content: [
        { type: "text", text: "Hello" },
        { type: "tool_use", id: "toolu-1", name: "Read", input: { file_path: "src/a.ts" } },
      ],
    },
  }));
  assert.equal(state.text, "Hello");
  applyClaudeSdkMessage(state, sdk({
    type: "user", parent_tool_use_id: null, tool_use_result: { lines: 12 },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu-1", content: "fallback" }] },
  }));
  applyClaudeSdkMessage(state, sdk({
    type: "result", subtype: "success", is_error: false, result: "Hello", errors: [],
    usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: {}, structured_output: undefined,
  }));
  assert.equal(state.text, "");
  assert.equal(state.toolNames.size, 0);

  const events = await drainEvents(state.events);
  assert.deepEqual(events[0], { type: "message.delta", text: "Hello" });
  assert.deepEqual(events[1], { type: "tool.started", name: "Read", input: { file_path: "src/a.ts" }, toolCallId: "toolu-1" });
  assert.deepEqual(events[2], { type: "tool.completed", name: "Read", output: { lines: 12 }, toolCallId: "toolu-1" });
  assert.ok(events.some((event) => event.type === "usage.reported" && event.usage.output_tokens === 5));
  assert.ok(events.some((event) => event.type === "message.completed" && event.text === "Hello"));
  assert.ok(events.some((event) => event.type === "turn.completed" && event.outcome === "done"));
});

test("claude sdk non-streamed commentary emits message.delta before tool.started", async () => {
  const state: ClaudeMessageState = {
    text: "", costSeen: 0, resumed: false, streamedInMessage: false, toolNames: new Map(), events: new AsyncQueue<EngineEvent>(), compactWaiters: [],
  };
  const sdk = (value: unknown) => value as SDKMessage;
  applyClaudeSdkMessage(state, sdk({
    type: "assistant", parent_tool_use_id: null,
    message: {
      model: "claude-test", usage: { input_tokens: 10, output_tokens: 5 },
      content: [
        { type: "text", text: "已定位到问题，正在修复配置。" },
        { type: "tool_use", id: "toolu-2", name: "Edit", input: { file_path: "src/a.ts" } },
      ],
    },
  }));
  applyClaudeSdkMessage(state, sdk({
    type: "assistant", parent_tool_use_id: "sub-1",
    message: {
      model: "claude-test", usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "text", text: "subagent text should not emit top-level delta" }],
    },
  }));
  state.events.close();
  const events = await drainEvents(state.events);
  assert.deepEqual(events[0], { type: "message.delta", text: "已定位到问题，正在修复配置。" });
  assert.deepEqual(events[1], { type: "tool.started", name: "Edit", input: { file_path: "src/a.ts" }, toolCallId: "toolu-2" });
  assert.equal(events.length, 2);
});

test("pi events expose streaming text deltas and stable tool call ids", async () => {
  const state = {
    text: "", events: new AsyncQueue<EngineEvent>(), report: undefined, usage: { input: 0, output: 0, cacheRead: 0 },
  } as unknown as PiState;
  applyPiEvent(state, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "流式" } });
  applyPiEvent(state, { type: "tool_execution_start", toolCallId: "pi-1", toolName: "read", args: { path: "a.ts" } });
  applyPiEvent(state, { type: "tool_execution_end", toolCallId: "pi-1", toolName: "read", result: "ok" });

  const events = await drainEvents(state.events);
  assert.deepEqual(events, [
    { type: "message.delta", text: "流式" },
    { type: "tool.started", name: "read", input: { path: "a.ts" }, toolCallId: "pi-1" },
    { type: "tool.completed", name: "read", output: "ok", toolCallId: "pi-1" },
  ]);
  assert.equal(state.text, "流式");
});

test("pi terminal assistant states map aborts and provider errors to terminal turn events", async () => {
  const aborted = { text: "", events: new AsyncQueue<EngineEvent>(), report: undefined, usage: { input: 0, output: 0, cacheRead: 0 } } as unknown as PiState;
  applyPiEvent(aborted, { type: "agent_start" });
  applyPiEvent(aborted, { type: "message_end", message: { role: "assistant", content: [], stopReason: "aborted", errorMessage: "This operation was aborted" } });
  applyPiEvent(aborted, { type: "agent_end" });
  const abortedEvents = await drainEvents(aborted.events);
  assert.equal(abortedEvents.at(-1)?.type, "turn.completed");
  assert.equal((abortedEvents.at(-1) as Extract<EngineEvent, { type: "turn.completed" }>).outcome, "interrupted");
  assert.ok(abortedEvents.some((event) => event.type === "usage.reported"));

  const failed = { text: "", events: new AsyncQueue<EngineEvent>(), report: undefined, usage: { input: 0, output: 0, cacheRead: 0 } } as unknown as PiState;
  applyPiEvent(failed, { type: "agent_start" });
  applyPiEvent(failed, { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "provider stream ended" } });
  applyPiEvent(failed, { type: "agent_end" });
  const failedEvents = await drainEvents(failed.events);
  assert.deepEqual(failedEvents.at(-1), { type: "turn.failed", kind: "engine_error", message: "provider stream ended" });
});

test("pi sendTurn returns immediately without blocking on session.prompt and reports async prompt errors once", async () => {
  const adapter = new PiAdapter();
  const handle = await adapter.open({
    sessionId: "pi-nonblocking", workerId: "w-pi", cwd: "/repo", env: {}, role: "interactive",
    access: "write", sandbox: "L1", systemPrompt: "",
  });
  let rejectPrompt!: (err: Error) => void;
  const promptPromise = new Promise<void>((_resolve, reject) => { rejectPrompt = reject; });
  const states = (adapter as unknown as { states: Map<string, PiState> }).states;
  const state = states.get(handle.sessionId)!;
  state.session = {
    isStreaming: false,
    prompt: () => promptPromise,
    dispose: () => undefined,
  } as unknown as PiState["session"];

  const receipt = await adapter.sendTurn(handle, { text: "generate image", messageId: "msg-1" });
  assert.deepEqual(receipt, { accepted: true, delivery: "native" });

  rejectPrompt(new Error("pi upstream failed"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const events = await drainEvents(state.events);
  assert.deepEqual(events, [
    { type: "turn.started", turnId: "msg-1" },
    { type: "turn.failed", kind: "engine_error", message: "pi upstream failed" },
  ]);
});

test("question-shared generic normalization wraps legacy shapes and is idempotent", () => {
  const legacy = normalizeGenericQuestion({ question: "继续吗？" });
  assert.equal(legacy.source, "generic");
  assert.equal(legacy.mode, "questions");
  assert.deepEqual(legacy.questions, [{ id: "q-0", question: "继续吗？", kind: "text", required: true }]);

  const prompt = normalizeGenericQuestion({ prompt: "确认操作" });
  assert.equal(prompt.questions[0]?.question, "确认操作");

  const normalized: NormalizedQuestionDetail = {
    source: "claude_ask", mode: "questions", title: "标题",
    questions: [{ id: "q-0", question: "选一个", kind: "choice", options: [{ label: "A" }] }],
  };
  const copy = normalizeGenericQuestion(normalized);
  assert.deepEqual(copy, normalized);
  assert.notEqual(copy, normalized);

  const listed = normalizeGenericQuestion({ questions: [{ question: "q", options: ["a", "b"] }] });
  assert.equal(listed.questions[0]?.kind, "choice");
  assert.deepEqual(listed.questions[0]?.options, [{ label: "a" }, { label: "b" }]);
});

test("elicitation normalization covers form field kinds and response actions", () => {
  const params = {
    mode: "form",
    message: "填写信息",
    requestedSchema: {
      title: "配置",
      type: "object",
      properties: {
        name: { type: "string", title: "名称", description: "输入名称", default: "tom" },
        color: { type: "string", enum: ["red", "blue"], enumNames: ["红色", "blue"] },
        size: { type: "string", oneOf: [{ const: "s", title: "Small", description: "small size" }, { const: "m", title: "m" }] },
        tags: { type: "array", items: { anyOf: [{ const: "a", title: "A" }, { const: "b" }] } },
        levels: { type: "array", items: { enum: ["x", "y"] } },
        agree: { type: "boolean", default: true },
        count: { type: "integer", default: 3 },
        secret: { type: "string", format: "password" },
      },
      required: ["name", "agree"],
    },
  };
  const detail = normalizeElicitationToQuestion(params);
  assert.equal(detail.source, "elicitation");
  assert.equal(detail.mode, "form");
  assert.equal(detail.title, "配置");
  assert.equal(detail.description, "填写信息");
  const byId = new Map(detail.questions.map((q) => [q.id, q]));

  const name = byId.get("name");
  assert.equal(name?.kind, "text");
  assert.equal(name?.header, "名称");
  assert.equal(name?.question, "输入名称");
  assert.equal(name?.required, true);
  assert.equal(name?.defaultValue, "tom");

  const color = byId.get("color");
  assert.equal(color?.kind, "choice");
  assert.equal(color?.multiSelect, false);
  assert.deepEqual(color?.options, [{ label: "red", description: "红色" }, { label: "blue" }]);

  const size = byId.get("size");
  assert.deepEqual(size?.options, [{ label: "s", description: "Small · small size" }, { label: "m" }]);

  const tags = byId.get("tags");
  assert.equal(tags?.kind, "choice");
  assert.equal(tags?.multiSelect, true);
  assert.deepEqual(tags?.options, [{ label: "a", description: "A" }, { label: "b" }]);

  const levels = byId.get("levels");
  assert.deepEqual(levels?.options, [{ label: "x" }, { label: "y" }]);

  const agree = byId.get("agree");
  assert.equal(agree?.kind, "boolean");
  assert.equal(agree?.defaultValue, true);
  assert.equal(agree?.required, true);

  const count = byId.get("count");
  assert.equal(count?.kind, "number");
  assert.equal(count?.defaultValue, 3);

  const secret = byId.get("secret");
  assert.equal(secret?.kind, "text");
  assert.equal(secret?.secret, true);

  const answer: NormalizedQuestionAnswer = {
    status: "answered",
    answers: {
      name: { text: "x", value: "x" },
      color: { selected: ["red"] },
      size: { selected: ["s"] },
      tags: { selected: ["a", "b"] },
      agree: { value: true },
      count: { value: 5 },
      secret: { text: "pw", value: "pw" },
    },
  };
  const accept = buildElicitationResponse(detail, { approved: true, value: answer });
  assert.deepEqual(accept, {
    action: "accept",
    content: { name: "x", color: "red", size: "s", tags: ["a", "b"], agree: true, count: 5, secret: "pw" },
  });

  assert.deepEqual(buildElicitationResponse(detail, { approved: false }), { action: "decline" });
  assert.deepEqual(buildElicitationResponse(detail, { approved: true, value: { answers: {}, status: "skipped" } }), { action: "cancel" });
  assert.deepEqual(buildElicitationResponse(detail, { approved: false, value: { answers: {}, status: "skipped" } }), { action: "cancel" });

  const url = normalizeElicitationToQuestion({ mode: "url", url: "https://example.com/auth", message: "需要授权" });
  assert.equal(url.mode, "url");
  assert.equal(url.url, "https://example.com/auth");
  assert.equal(url.questions.length, 0);
  assert.deepEqual(buildElicitationResponse(url, { approved: true }), { action: "accept" });
});

test("buildClaudeAccessOptions keeps default permission mode and gates read-only tools", () => {
  const readOnly = buildClaudeAccessOptions({ access: "read_only" });
  assert.equal(readOnly.permissionMode, "default");
  assert.notEqual(readOnly.permissionMode, "dontAsk");
  assert.deepEqual(readOnly.allowedTools, ["Read", "Glob", "Grep"]);
  assert.deepEqual(readOnly.disallowedTools, ["Edit", "Write", "MultiEdit", "NotebookEdit"]);
  const write = buildClaudeAccessOptions({ access: "write" });
  assert.deepEqual(write, { permissionMode: "default" });
});

test("handleClaudeCanUseTool routes AskUserQuestion through the question contract", async () => {
  const input = {
    questions: [
      { question: "选一个方案", header: "方案", multiSelect: false, options: [{ label: "A", description: "a desc", preview: "diff-preview" }, { label: "B" }] },
      { question: "选择标签", multiSelect: true, options: [{ label: "x" }] },
    ],
  };
  const asked: Array<{ requestId: string; kind: string; detail: unknown }> = [];
  const decision = {
    approved: true,
    value: { answers: { "q-0": { selected: ["A"] }, "q-1": { selected: ["x"], otherText: "自定义" } }, status: "answered" },
  };
  const ask = async (requestId: string, kind: "permission" | "question", detail: unknown) => {
    asked.push({ requestId, kind, detail });
    return decision;
  };
  const options = { requestId: "req-ask", toolUseID: "tu-1" } as unknown as Parameters<typeof handleClaudeCanUseTool>[3];
  const result = await handleClaudeCanUseTool(ask, "AskUserQuestion", input, options);
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.kind, "question");
  const detail = asked[0]?.detail as NormalizedQuestionDetail;
  assert.equal(detail.source, "claude_ask");
  assert.equal(detail.questions.length, 2);
  assert.equal(detail.questions[0]?.allowOther, true);
  assert.equal(detail.questions[0]?.options?.[0]?.preview, "diff-preview");
  assert.equal(detail.questions[1]?.multiSelect, true);
  assert.deepEqual(result, {
    behavior: "allow",
    updatedInput: { ...input, answers: { "选一个方案": "A", "选择标签": "x, 自定义" } },
  });

  const denied = await handleClaudeCanUseTool(async () => ({ approved: false, reason: "用户取消" }), "AskUserQuestion", input, options);
  assert.deepEqual(denied, { behavior: "deny", message: "用户取消" });
  const skipped = await handleClaudeCanUseTool(async () => ({ approved: true, value: { answers: {}, status: "skipped" } }), "AskUserQuestion", input, options);
  assert.deepEqual(skipped, { behavior: "deny", message: "User cancelled question" });

  asked.length = 0;
  const bash = await handleClaudeCanUseTool(ask, "Bash", { command: "ls" }, options);
  assert.equal(asked[0]?.kind, "permission");
  assert.deepEqual((asked[0]?.detail as Record<string, unknown>).tool, "Bash");
  assert.deepEqual(bash, { behavior: "allow" });
});

test("handleCodexServerRequest maps requestUserInput through the question contract", async () => {
  const params = {
    itemId: "item-1",
    questions: [
      { id: "q1", header: "选择", question: "Pick one", isOther: true, isSecret: false, multiSelect: true, options: [{ label: "o1", description: "d" }] },
    ],
  };
  const asked: Array<{ requestId: string; kind: string; detail: unknown }> = [];
  const ask = (decision: unknown) => async (requestId: string, kind: "permission" | "question", detail: unknown) => {
    asked.push({ requestId, kind, detail });
    return decision;
  };
  const decision = { approved: true, value: { answers: { q1: { selected: ["o1"], otherText: "other" } }, status: "answered" } };
  const result = await handleCodexServerRequest(ask(decision), "item/tool/requestUserInput", params);
  assert.equal(asked[0]?.requestId, "item-1");
  assert.equal(asked[0]?.kind, "question");
  const detail = asked[0]?.detail as NormalizedQuestionDetail;
  assert.equal(detail.source, "codex_input");
  assert.equal(detail.questions[0]?.id, "q1");
  assert.equal(detail.questions[0]?.header, "选择");
  assert.equal(detail.questions[0]?.allowOther, true);
  assert.equal(detail.questions[0]?.multiSelect, true);
  assert.deepEqual(result, { answers: { q1: { answers: ["o1", "other"] } } });

  asked.length = 0;
  const bareString = await handleCodexServerRequest(ask({ approved: true, value: "plain text" }), "item/tool/requestUserInput", params);
  assert.deepEqual(bareString, { answers: { q1: { answers: ["plain text"] } } });

  const denied = await handleCodexServerRequest(ask({ approved: false }), "item/tool/requestUserInput", params);
  assert.deepEqual(denied, { answers: {} });
  const skipped = await handleCodexServerRequest(ask({ approved: true, value: { answers: {}, status: "skipped" } }), "item/tool/requestUserInput", params);
  assert.deepEqual(skipped, { answers: {} });

  await assert.rejects(() => handleCodexServerRequest(ask(true), "unknown/method", {}), /Unsupported Codex server request/);
});

test("handleCodexServerRequest maps elicitation requests in form and url modes", async () => {
  const formParams = {
    elicitationId: "el-1", mode: "form",
    requestedSchema: { type: "object", properties: { agree: { type: "boolean" } }, required: ["agree"] },
  };
  const asked: Array<{ requestId: string; kind: string; detail: unknown }> = [];
  const ask = (decision: unknown) => async (requestId: string, kind: "permission" | "question", detail: unknown) => {
    asked.push({ requestId, kind, detail });
    return decision;
  };
  const result = await handleCodexServerRequest(ask({ approved: true, value: { answers: { agree: { value: true } }, status: "answered" } }), "mcpServer/elicitation/request", formParams);
  assert.equal(asked[0]?.requestId, "el-1");
  assert.equal(asked[0]?.kind, "question");
  const detail = asked[0]?.detail as NormalizedQuestionDetail;
  assert.equal(detail.source, "elicitation");
  assert.deepEqual(result, { action: "accept", content: { agree: true } });

  const url = await handleCodexServerRequest(ask({ approved: true }), "mcpServer/elicitation/request", { elicitationId: "el-2", mode: "url", url: "https://example.com" });
  assert.deepEqual(url, { action: "accept" });
  const declined = await handleCodexServerRequest(ask({ approved: false }), "mcpServer/elicitation/request", formParams);
  assert.deepEqual(declined, { action: "decline" });
});

test("handleCodexServerRequest routes Codex MCP tool-call elicitations as permission approvals", async () => {
  const asked: Array<{ requestId: string; kind: string; detail: Record<string, unknown> }> = [];
  const ask = (decision: unknown) => async (requestId: string, kind: "permission" | "question", detail: unknown) => {
    asked.push({ requestId, kind, detail: detail as Record<string, unknown> });
    return decision;
  };
  const params = {
    threadId: "thr-1",
    turnId: "turn-1",
    serverName: "tomia",
    mode: "form",
    message: 'Allow the tomia MCP server to run tool "generate_image"?',
    requestedSchema: { type: "object", properties: {} },
    _meta: {
      codex_approval_kind: "mcp_tool_call",
      persist: ["session", "always"],
      tool_description: "Generate a new image",
      tool_params: { prompt: "app icon", save_path: "assets/icon.png" },
    },
  };

  const accepted = await handleCodexServerRequest(ask({ approved: true }), "mcpServer/elicitation/request", params);
  assert.deepEqual(accepted, { action: "accept", content: {} });
  assert.equal(asked[0]?.kind, "permission");
  assert.equal(asked[0]?.detail.tool, "mcp__tomia__generate_image");
  assert.equal(asked[0]?.detail.question, params.message);
  assert.deepEqual(asked[0]?.detail.input, { prompt: "app icon", save_path: "assets/icon.png" });

  const declined = await handleCodexServerRequest(ask({ approved: false }), "mcpServer/elicitation/request", params);
  assert.deepEqual(declined, { action: "decline" });

  asked.length = 0;
  const fallbackAccepted = await handleCodexServerRequest(ask({ approved: true }), "mcpServer/elicitation/request", {
    serverName: "tomia",
    mode: "form",
    message: 'Allow the tomia MCP server to run tool "generate_image"?',
    requestedSchema: { type: "object", properties: {} },
  });
  assert.deepEqual(fallbackAccepted, { action: "accept", content: {} });
  assert.equal(asked[0]?.kind, "permission");
  assert.equal(asked[0]?.detail.tool, "mcp__tomia__generate_image");
});

test("ACP client capabilities and elicitation round-trip follow the question contract", async () => {
  assert.deepEqual(ACP_CLIENT_CAPABILITIES, { elicitation: { form: {}, url: {} } });

  const state = { sessionId: "s-1", events: new AsyncQueue<EngineEvent>(), approvals: new Map<string, (decision: unknown) => void>() };
  const params = {
    sessionId: "s-1", mode: "form", message: "请确认",
    requestedSchema: { type: "object", properties: { agree: { type: "boolean" }, name: { type: "string" } }, required: ["agree"] },
  } as unknown as CreateElicitationRequest;

  const pending = handleAcpElicitation(state, params);
  await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  assert.equal(state.approvals.size, 1);
  const requestId = [...state.approvals.keys()][0]!;
  const resolver = state.approvals.get(requestId)!;
  resolver({ approved: true, value: { answers: { agree: { value: true }, name: { text: "tom", value: "tom" } }, status: "answered" } });
  const response = await pending;
  assert.deepEqual(response, { action: "accept", content: { agree: true, name: "tom" } });

  state.events.close();
  const events: EngineEvent[] = [];
  for await (const event of state.events) events.push(event);
  const questionEvent = events.find((event) => event.type === "question.asked");
  assert.ok(questionEvent && questionEvent.type === "question.asked");
  assert.equal((questionEvent.detail as NormalizedQuestionDetail).source, "elicitation");

  const state2 = { sessionId: "s-1", events: new AsyncQueue<EngineEvent>(), approvals: new Map<string, (decision: unknown) => void>() };
  const cancelPromise = handleAcpElicitation(state2, params);
  await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  state2.approvals.get([...state2.approvals.keys()][0]!)!({ approved: true, value: { answers: {}, status: "skipped" } });
  assert.deepEqual(await cancelPromise, { action: "cancel" });

  const state3 = { sessionId: "s-1", events: new AsyncQueue<EngineEvent>(), approvals: new Map<string, (decision: unknown) => void>() };
  const declinePromise = handleAcpElicitation(state3, params);
  await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  state3.approvals.get([...state3.approvals.keys()][0]!)!({ approved: false });
  assert.deepEqual(await declinePromise, { action: "decline" });

  const state4 = { sessionId: "s-1", events: new AsyncQueue<EngineEvent>(), approvals: new Map<string, (decision: unknown) => void>() };
  await assert.rejects(
    () => handleAcpElicitation(state4, { ...params, sessionId: "other-session" }),
    /Elicitation for another session/,
  );
});

test("buildPiAskUserTool suspends on ask_user and maps answers through the question contract", async () => {
  const state = { events: new AsyncQueue<EngineEvent>(), approvals: new Map<string, (decision: unknown) => void>() } as unknown as PiState;
  const tool = buildPiAskUserTool(state);
  const execute = tool.execute as unknown as (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; details: { status: string; answers?: Record<string, { values: string[]; text: string }>; reason?: string } }>;

  const multi = execute("tc-1", {
    title: "确认需求",
    questions: [
      { question: "选择方案", options: [{ label: "A" }, { label: "B" }] },
      { id: "custom", question: "补充说明" },
    ],
  });
  await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  assert.ok(state.approvals.has("tc-1"));
  state.approvals.get("tc-1")!({
    approved: true,
    value: { answers: { "q-0": { selected: ["A"] }, custom: { text: "备注", value: "备注" } }, status: "answered" },
  });
  const result = await multi;
  assert.equal(result.details.status, "answered");
  assert.equal(result.details.answers?.["q-0"]?.text, "A");
  assert.deepEqual(result.details.answers?.["q-0"]?.values, ["A"]);
  assert.equal(result.details.answers?.custom?.text, "备注");
  assert.equal(JSON.parse(result.content[0]!.text).status, "answered");

  state.events.close();
  const events: EngineEvent[] = [];
  for await (const event of state.events) events.push(event);
  const asked = events.find((event) => event.type === "question.asked");
  assert.ok(asked && asked.type === "question.asked");
  assert.equal(asked.requestId, "tc-1");
  const detail = asked.detail as NormalizedQuestionDetail;
  assert.equal(detail.source, "pi_ask");
  assert.equal(detail.title, "确认需求");
  assert.equal(detail.questions[0]?.allowOther, true);
  assert.equal(detail.questions[1]?.allowOther, false);

  const state2 = { events: new AsyncQueue<EngineEvent>(), approvals: new Map<string, (decision: unknown) => void>() } as unknown as PiState;
  const tool2 = buildPiAskUserTool(state2);
  const execute2 = tool2.execute as unknown as typeof execute;
  const single = execute2("", { question: "继续吗", options: [{ label: "是" }] });
  await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  const key = [...state2.approvals.keys()][0]!;
  assert.ok(key.startsWith("pi-ask-"));
  state2.approvals.get(key)!({ approved: false, reason: "用户拒绝" });
  const cancelled = await single;
  assert.equal(cancelled.details.status, "cancelled");
  assert.equal(cancelled.details.reason, "用户拒绝");

  const shorthand = normalizeGenericQuestion({});
  assert.equal(shorthand.questions[0]?.question, "请确认");
});


test("claude streams thinking deltas and completed thinking blocks with compaction hook", async () => {
  const state: ClaudeMessageState = {
    text: "", costSeen: 0, resumed: false, streamedInMessage: false, toolNames: new Map(), events: new AsyncQueue<EngineEvent>(), compactWaiters: [],
  };
  const sdk = (value: unknown) => value as SDKMessage;
  applyClaudeSdkMessage(state, sdk({
    type: "stream_event", parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先分析" } },
  }));
  applyClaudeSdkMessage(state, sdk({
    type: "assistant", parent_tool_use_id: null,
    message: { model: "claude-test", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "thinking", thinking: "完整思考" }] },
  }));
  state.events.close();
  const events: EngineEvent[] = [];
  for await (const event of state.events) events.push(event);
  assert.deepEqual(events[0], { type: "reasoning.delta", text: "先分析" });
  assert.ok(!events.some((event) => event.type === "reasoning.completed"));
});

test("codex notifications pass reasoning deltas command output and reasoning completion", async () => {
  const state = { turnId: undefined, text: "", events: new AsyncQueue<EngineEvent>() };
  applyCodexNotification(state, "item/reasoning/textDelta", { delta: "推理" });
  applyCodexNotification(state, "item/commandExecution/outputDelta", { itemId: "cmd-1", delta: "out\n" });
  applyCodexNotification(state, "item/completed", { item: { type: "reasoning", summary: ["一", "二"] } });
  state.events.close();
  const events: EngineEvent[] = [];
  for await (const event of state.events) events.push(event);
  assert.deepEqual(events[0], { type: "reasoning.delta", text: "推理" });
  assert.deepEqual(events[1], { type: "tool.output", name: "commandExecution", toolCallId: "cmd-1", delta: "out\n" });
  assert.deepEqual(events[2], { type: "reasoning.completed", text: "一\n二" });
});

test("pi passes thinking deltas partial tool output and compaction status", async () => {
  const state = { text: "", events: new AsyncQueue<EngineEvent>(), report: undefined, usage: { input: 0, output: 0, cacheRead: 0 } } as unknown as PiState;
  applyPiEvent(state, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "想想" } });
  applyPiEvent(state, { type: "tool_execution_update", toolCallId: "pi-1", toolName: "bash", partialResult: "partial" });
  applyPiEvent(state, { type: "compaction_start" });
  state.events.close();
  const events: EngineEvent[] = [];
  for await (const event of state.events) events.push(event);
  assert.deepEqual(events[0], { type: "reasoning.delta", text: "想想" });
  assert.deepEqual(events[1], { type: "tool.output", name: "bash", toolCallId: "pi-1", delta: "partial" });
  assert.deepEqual(events[2], { type: "turn.status", phase: "compacting" });
});

test("acp passes agent thoughts in-progress tool output and compaction status", async () => {
  const state: AcpEventState = { text: "", costSeen: 0, toolNames: new Map(), events: new AsyncQueue<EngineEvent>() };
  applyAcpSessionUpdate(state, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考" } });
  applyAcpSessionUpdate(state, { sessionUpdate: "tool_call_update", toolCallId: "tool-1", title: "Bash", status: "in_progress", rawOutput: { text: "partial" } });
  applyAcpSessionUpdate(state, { sessionUpdate: "compaction_update", status: "started" });
  state.events.close();
  const events: EngineEvent[] = [];
  for await (const event of state.events) events.push(event);
  assert.deepEqual(events[0], { type: "reasoning.delta", text: "思考" });
  assert.deepEqual(events[1], { type: "tool.output", name: "Bash", toolCallId: "tool-1", delta: "partial" });
  assert.deepEqual(events[2], { type: "turn.status", phase: "compacting" });
});

test("claude compact command formatting and post-compact summary extraction", () => {
  assert.equal(formatClaudeCompactCommand(), "/compact");
  assert.equal(formatClaudeCompactCommand("  支付模块 "), "/compact 支付模块");
  assert.equal(extractPostCompactSummary({ compact_summary: "交接摘要" }), "交接摘要");
  assert.equal(extractPostCompactSummary({ compact_summary: "   " }), undefined);
  assert.equal(extractPostCompactSummary({}), undefined);
  assert.equal(extractPostCompactSummary(null), undefined);
  assert.equal(extractPostCompactSummary("x"), undefined);
});

test("codex maps thread/compacted notification to context.compacted", async () => {
  const state = { turnId: undefined, text: "", events: new AsyncQueue<EngineEvent>() };
  applyCodexNotification(state, "thread/compacted", {});
  applyCodexNotification(state, "item/completed", { item: { type: "contextCompaction" } });
  state.events.close();
  const events: EngineEvent[] = [];
  for await (const event of state.events) events.push(event);
  assert.equal(events.filter((event) => event.type === "context.compacted").length, 2);
});

test("codex compact invokes thread/compact/start RPC with thread id", async () => {
  const adapter = new CodexAdapter();
  const calls: Array<{ method: string; params: unknown }> = [];
  const state = {
    ref: "thread-1",
    events: new AsyncQueue<EngineEvent>(),
    rpc: { request: async (method: string, params: unknown) => { calls.push({ method, params }); return {}; }, close: () => undefined },
  };
  (adapter as unknown as { states: Map<string, unknown> }).states.set("s1", state);
  const result = await adapter.compact({ sessionId: "s1" });
  assert.equal(result.native, true);
  assert.deepEqual(calls, [{ method: "thread/compact/start", params: { threadId: "thread-1" } }]);
});

test("pi compact delegates to session.compact with focus and trims summary", async () => {
  const adapter = new PiAdapter();
  const focuses: Array<string | undefined> = [];
  const state = {
    session: { compact: async (focus?: string) => { focuses.push(focus); return { summary: "  Pi 摘要  " }; } },
    events: new AsyncQueue<EngineEvent>(),
  };
  (adapter as unknown as { states: Map<string, unknown> }).states.set("s1", state);
  const result = await adapter.compact({ sessionId: "s1" }, { focus: "订单" });
  assert.deepEqual(focuses, ["订单"]);
  assert.equal(result.summary, "Pi 摘要");
  assert.equal(result.native, true);
});

test("codex compact throws when thread is not open instead of silently succeeding", async () => {
  const adapter = new CodexAdapter();
  (adapter as unknown as { states: Map<string, unknown> }).states.set("s1", {
    spec: { sessionId: "s1", cwd: process.cwd(), env: {} },
    events: new AsyncQueue<EngineEvent>(),
    text: "", approvals: new Map(), closing: false,
  });
  await assert.rejects(() => adapter.compact({ sessionId: "s1" }), /Codex thread is not open/);
});

test("claude close rejects pending compact waiters without hanging", async () => {
  const adapter = new ClaudeCodeAdapter();
  const rejections: string[] = [];
  let resolveWaiter!: (summary?: string) => void;
  let rejectWaiter!: (err: Error) => void;
  const pending = new Promise<string | undefined>((resolve, reject) => { resolveWaiter = resolve; rejectWaiter = reject; });
  void resolveWaiter;
  const state = {
    compactWaiters: [{ resolve: (summary?: string) => resolveWaiter(summary), reject: (err: Error) => { rejections.push(err.message); rejectWaiter(err); } }],
    input: { close: () => undefined },
    events: new AsyncQueue<EngineEvent>(),
  };
  (adapter as unknown as { states: Map<string, unknown> }).states.set("s1", state);
  await adapter.close({ sessionId: "s1" });
  assert.deepEqual(rejections, ["Claude session closed"]);
  await assert.rejects(pending, /Claude session closed/);
  assert.equal(state.compactWaiters.length, 0);
});

test("codex updateConfig patches model effort access in place", async () => {
  const adapter = new CodexAdapter();
  const state = { spec: { sessionId: "s1", cwd: process.cwd(), env: {}, model: "m1", effort: "low", access: "write" as const }, events: new AsyncQueue<EngineEvent>() };
  (adapter as unknown as { states: Map<string, unknown> }).states.set("s1", state);
  const result = await adapter.updateConfig!({ sessionId: "s1" }, { model: "m2", effort: "high", access: "read_only" });
  assert.equal(result, true);
  assert.equal(state.spec.model, "m2");
  assert.equal(state.spec.effort, "high");
  assert.equal(state.spec.access, "read_only");
});

test("claude updateConfig hot-swaps model and access for interactive role but rejects effort change", async () => {
  const adapter = new ClaudeCodeAdapter();
  const models: string[] = [];
  const state = {
    spec: { sessionId: "s1", cwd: process.cwd(), env: {}, model: "m1", effort: "low", access: "write" as const, role: "interactive" },
    events: new AsyncQueue<EngineEvent>(),
    query: { setModel: async (model: string) => { models.push(model); } },
    compactWaiters: [],
  };
  (adapter as unknown as { states: Map<string, unknown> }).states.set("s1", state);
  assert.equal(await adapter.updateConfig!({ sessionId: "s1" }, { model: "m2", access: "read_only" }), true);
  assert.deepEqual(models, ["m2"]);
  assert.equal(state.spec.model, "m2");
  assert.equal(state.spec.access, "read_only");
  assert.equal(await adapter.updateConfig!({ sessionId: "s1" }, { effort: "high" }), false);
});

test("claude access options never lock tools for interactive role but keep read-only roles locked", () => {
  const interactiveRead = buildClaudeAccessOptions({ access: "read_only", role: "interactive" } as never);
  assert.equal(interactiveRead.allowedTools, undefined);
  assert.equal(interactiveRead.disallowedTools, undefined);
  const interactiveWrite = buildClaudeAccessOptions({ access: "write", role: "interactive" } as never);
  assert.equal(interactiveWrite.allowedTools, undefined);
  const collabRead = buildClaudeAccessOptions({ access: "read_only", role: "collab:reviewer" } as never);
  assert.deepEqual(collabRead.allowedTools, ["Read", "Glob", "Grep"]);
  assert.deepEqual(collabRead.disallowedTools, ["Edit", "Write", "MultiEdit", "NotebookEdit"]);
  const noRole = buildClaudeAccessOptions({ access: "read_only" } as never);
  assert.deepEqual(noRole.disallowedTools, ["Edit", "Write", "MultiEdit", "NotebookEdit"]);
});

test("pi updateConfig hot-swaps effort and access with tool gating but rejects model change", async () => {
  const adapter = new PiAdapter();
  const thinking: string[] = [];
  const toolSets: string[][] = [];
  const state = {
    spec: { sessionId: "s1", cwd: process.cwd(), env: {}, model: "m1", effort: "low", access: "write" as const },
    events: new AsyncQueue<EngineEvent>(),
    session: {
      setThinkingLevel: (level: string) => { thinking.push(level); },
      setActiveToolsByName: (tools: string[]) => { toolSets.push(tools); },
    },
  };
  (adapter as unknown as { states: Map<string, unknown> }).states.set("s1", state);
  assert.equal(await adapter.updateConfig!({ sessionId: "s1" }, { effort: "high", access: "read_only" }), true);
  assert.deepEqual(thinking, ["high"]);
  assert.deepEqual(toolSets, [["read", "grep", "find", "ls", "artifact_get", "ask_user", "update_plan"]]);
  assert.equal(await adapter.updateConfig!({ sessionId: "s1" }, { access: "write" }), true);
  assert.deepEqual(toolSets.at(-1), ["read", "bash", "edit", "write", "grep", "find", "ls", "artifact_get", "ask_user", "update_plan"]);
  assert.equal(await adapter.updateConfig!({ sessionId: "s1" }, { model: "m2" }), false);
});

test("findSystemBinary resolves POSIX and Windows binaries across PATH and standard install dirs", () => {
  const posixFiles = new Set(["/home/u/.local/bin/claude", "/custom/bin/my-codex"]);
  const posixOpts = {
    platform: "darwin" as const,
    home: "/home/u",
    env: { PATH: "/usr/bin:/bin" },
    isFile: (p: string) => posixFiles.has(p),
  };
  assert.equal(findSystemBinary("claude", undefined, posixOpts), "/home/u/.local/bin/claude");
  assert.equal(findSystemBinary("codex", "/custom/bin/my-codex", posixOpts), "/custom/bin/my-codex");
  assert.equal(findSystemBinary("codex", "/custom/bin/missing", posixOpts), undefined);
  assert.equal(resolveCodexBinary(undefined, posixOpts), "codex");
  assert.equal(resolveClaudeBinary(undefined, posixOpts), "/home/u/.local/bin/claude");

  const winFiles = new Set([
    "C:\\Users\\me\\.local\\bin\\claude.exe",
    "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd",
    "C:\\Tools\\codex.exe",
    "C:\\Tools\\codex.cmd",
  ]);
  const winOpts = {
    platform: "win32" as const,
    home: "C:\\Users\\me",
    env: { Path: "C:\\Windows\\System32", USERPROFILE: "C:\\Users\\me", APPDATA: "C:\\Users\\me\\AppData\\Roaming" },
    isFile: (p: string) => winFiles.has(p),
  };
  assert.equal(findSystemBinary("claude", undefined, winOpts), "C:\\Users\\me\\.local\\bin\\claude.exe");
  assert.equal(findSystemBinary("codex", undefined, winOpts), "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd");
  assert.equal(
    findSystemBinary("codex", undefined, { ...winOpts, env: { ...winOpts.env, Path: "C:\\Tools" } }),
    "C:\\Tools\\codex.exe",
  );
});

test("prepareSpawnCommand unwraps Windows npm cmd shims without shell injection", () => {
  const cmdPath = "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd";
  const jsPath = "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js";
  const shim = `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;

  const withNode = prepareSpawnCommand(cmdPath, ["app-server", "--stdio"], {
    platform: "win32",
    env: { Path: "C:\\Program Files\\nodejs" },
    isFile: (p) => p === cmdPath || p === jsPath || p === "C:\\Program Files\\nodejs\\node.exe",
    readText: () => shim,
  });
  assert.deepEqual(withNode, {
    command: "C:\\Program Files\\nodejs\\node.exe",
    args: [jsPath, "app-server", "--stdio"],
    shell: false,
  });

  const withoutNode = prepareSpawnCommand(cmdPath, ["--version"], {
    platform: "win32",
    env: { Path: "C:\\Windows" },
    isFile: (p) => p === cmdPath || p === jsPath,
    readText: () => shim,
  });
  assert.equal(withoutNode.shell, false);
  assert.equal(withoutNode.command, process.execPath);
  assert.deepEqual(withoutNode.args, [jsPath, "--version"]);
  assert.deepEqual(withoutNode.envPatch, { ELECTRON_RUN_AS_NODE: "1" });

  const plainBat = prepareSpawnCommand("C:\\Tools\\custom.bat", ["--version"], {
    platform: "win32",
    env: {},
    isFile: (p) => p === "C:\\Tools\\custom.bat",
    readText: () => "@echo off\r\necho custom 1.0.0\r\n",
  });
  assert.equal(plainBat.shell, true);

  const exe = prepareSpawnCommand("C:\\Users\\me\\.local\\bin\\claude.exe", ["--version"], { platform: "win32" });
  assert.deepEqual(exe, { command: "C:\\Users\\me\\.local\\bin\\claude.exe", args: ["--version"], shell: false });
});

test("semver parsing, version compatibility, and platform install hints work deterministically", () => {
  assert.deepEqual(parseSemver("2.1.348 (Claude Code)"), [2, 1, 348]);
  assert.deepEqual(parseSemver("codex-cli 0.167.0"), [0, 167, 0]);
  assert.equal(parseSemver("custom-build"), undefined);
  assert.ok(compareSemver([2, 1, 348], [2, 1, 261]) > 0);
  assert.ok(compareSemver([2, 1, 200], [2, 1, 261]) < 0);

  assert.equal(isVersionCompatible("2.1.348 (Claude Code)", ENGINE_MIN_VERSIONS["claude-code"]), true);
  assert.equal(isVersionCompatible("2.1.200 (Claude Code)", ENGINE_MIN_VERSIONS["claude-code"]), false);
  assert.equal(isVersionCompatible("codex-cli 0.167.0", ENGINE_MIN_VERSIONS.codex), true);
  assert.equal(isVersionCompatible("codex-cli 0.90.0", ENGINE_MIN_VERSIONS.codex), false);
  assert.equal(isVersionCompatible("custom-wrapper", ENGINE_MIN_VERSIONS.codex), true);
  assert.equal(isVersionCompatible(undefined, ENGINE_MIN_VERSIONS.codex), false);

  assert.match(engineInstallHint("claude-code", "win32")?.command ?? "", /install\.ps1/);
  assert.match(engineInstallHint("claude-code", "darwin")?.command ?? "", /install\.sh/);
  assert.equal(engineInstallHint("codex", "win32")?.command, "npm install -g @openai/codex");
  assert.equal(engineInstallHint("pi", "darwin"), undefined);
});

test("adapters throw actionable errors when custom binary path does not exist", async () => {
  const codex = new CodexAdapter();
  const codexHandle = await codex.open({
    sessionId: "missing-codex", workerId: "w1", role: "interactive", cwd: process.cwd(),
    access: "write", sandbox: "L1", systemPrompt: "", env: {}, logDir: process.cwd(),
    command: "/nonexistent/path/to/codex",
  });
  await assert.rejects(() => codex.sendTurn(codexHandle, { text: "hi", messageId: "m1" }), /未检测到 Codex CLI/);

  const claude = new ClaudeCodeAdapter();
  const claudeHandle = await claude.open({
    sessionId: "missing-claude", workerId: "w2", role: "interactive", cwd: process.cwd(),
    access: "write", sandbox: "L1", systemPrompt: "", env: {}, logDir: process.cwd(),
    command: "/nonexistent/path/to/claude",
  });
  await assert.rejects(() => claude.sendTurn(claudeHandle, { text: "hi", messageId: "m2" }), /未检测到 Claude Code CLI/);
});

test("resolveInitialDraftModel falls back to installed compatible engine and embedded pi", () => {
  const baseDiscovery = {
    magpie: { status: "not_found" as const, base_url: "http://127.0.0.1:3425", configured_providers: [], models: [] },
    detected_at: "2026-01-01T00:00:00.000Z",
    engines: [
      { engine: "codex" as const, installed: false, native_authenticated: false, capabilities: {} },
      { engine: "claude-code" as const, installed: true, version_compatible: false, native_authenticated: true, capabilities: {} },
      { engine: "pi" as const, installed: true, native_authenticated: false, capabilities: {} },
    ],
  };
  const fellBackToPi = resolveInitialDraftModel({ engine: "codex", provider_source: "native" }, baseDiscovery);
  assert.equal(fellBackToPi.engine, "pi");

  const withCompatibleClaude = {
    ...baseDiscovery,
    engines: [
      { engine: "codex" as const, installed: false, native_authenticated: false, capabilities: {} },
      { engine: "claude-code" as const, installed: true, version_compatible: true, native_authenticated: true, capabilities: {} },
      { engine: "pi" as const, installed: true, native_authenticated: false, capabilities: {} },
    ],
  };
  const fellBackToClaude = resolveInitialDraftModel({ engine: "codex", provider_source: "native" }, withCompatibleClaude);
  assert.equal(fellBackToClaude.engine, "claude-code");
});

test("warm sendTurn emits turn.started for ClaudeCode, ACP, and Antigravity adapters", async () => {
  const claude = new ClaudeCodeAdapter();
  const claudeHandle = await claude.open({
    sessionId: "claude-warm", workerId: "w-c", role: "interactive", cwd: process.cwd(),
    access: "write", sandbox: "L1", systemPrompt: "", env: {},
  });
  const claudeState = (claude as unknown as { states: Map<string, { query?: unknown; events: AsyncQueue<EngineEvent> }> }).states.get("claude-warm")!;
  claudeState.query = {};
  await claude.sendTurn(claudeHandle, { text: "follow up", messageId: "m-claude" });
  const claudeEvents = await drainEvents(claudeState.events);
  assert.deepEqual(claudeEvents, [{ type: "turn.started", turnId: "m-claude" }]);

  const acp = new AcpAdapter();
  const acpHandle = await acp.open({
    sessionId: "acp-warm", workerId: "w-a", role: "interactive", cwd: process.cwd(),
    access: "write", sandbox: "L1", systemPrompt: "", env: {},
  });
  const acpState = (acp as unknown as { states: Map<string, { connection?: unknown; sessionId?: string; events: AsyncQueue<EngineEvent> }> }).states.get("acp-warm")!;
  acpState.sessionId = "s-acp";
  acpState.connection = { agent: { request: () => new Promise(() => undefined) } };
  await acp.sendTurn(acpHandle, { text: "follow up", messageId: "m-acp" });
  const acpEvents = await drainEvents(acpState.events);
  assert.deepEqual(acpEvents, [{ type: "turn.started", turnId: "m-acp" }]);

  const agy = new AntigravityAdapter();
  const agyHandle = await agy.open({
    sessionId: "agy-warm", workerId: "w-g", role: "interactive", cwd: process.cwd(),
    access: "write", sandbox: "L1", systemPrompt: "", env: {},
  });
  const agyState = (agy as unknown as { states: Map<string, { connection?: unknown; sessionId?: string; events: AsyncQueue<EngineEvent> }> }).states.get("agy-warm")!;
  agyState.sessionId = "s-agy";
  agyState.connection = { agent: { request: () => new Promise(() => undefined) } };
  await agy.sendTurn(agyHandle, { text: "follow up", messageId: "m-agy" });
  const agyEvents = await drainEvents(agyState.events);
  assert.deepEqual(agyEvents, [{ type: "turn.started", turnId: "m-agy" }]);
});
