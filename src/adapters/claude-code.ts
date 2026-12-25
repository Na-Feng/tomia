import { query, type CanUseTool, type ElicitationResult, type HookInput, type Options, type Query, type SDKMessage, type SDKUserMessage, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type { EngineAdapter, EngineEvent, SessionHandle, SessionSpec, TurnInput, TurnReceipt, Usage } from "../types.js";
import { isNonMutatingImageTool, isReadOnlyToolName } from "../approvals.js";
import { isForbiddenWorkspacePath } from "../workspace.js";
import { toClaudeMcpServers } from "../external-mcp.js";
import { ProcessGroups } from "../isolation.js";
import { isWithinDirectory } from "../platform.js";
import { errorMessage } from "../log.js";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { AsyncQueue } from "./util.js";
import { findSystemBinary } from "./engine-binaries.js";
import { buildClaudeAskUserQuestionResponse, buildElicitationResponse, normalizeClaudeAskUserQuestion, normalizeElicitationToQuestion, normalizeGenericQuestion } from "./question-shared.js";

export interface ClaudeMessageState {
  ref?: string;
  text: string;
  costSeen: number;
  resumed: boolean;
  lastAssistant?: ClaudeAssistantUsage;
  streamedInMessage: boolean;
  streamedThinking?: boolean;
  toolNames: Map<string, string>;
  events: AsyncQueue<EngineEvent>;
  lastCompactSummary?: string;
  compactWaiters: Array<{ resolve: (summary?: string) => void; reject: (err: Error) => void }>;
}

interface ClaudeState extends ClaudeMessageState {
  spec: SessionSpec;
  query?: Query;
  input: AsyncQueue<SDKUserMessage>;
  approvals: Map<string, (decision: unknown) => void>;
  closing?: boolean;
}

type ClaudeAssistantUsage = Pick<Extract<SDKMessage, { type: "assistant" }>["message"], "model" | "usage">;
type ClaudeModelUsage = Extract<SDKMessage, { type: "result" }>["modelUsage"];

export class ClaudeCodeAdapter implements EngineAdapter {
  readonly engine = "claude-code" as const;
  private readonly states = new Map<string, ClaudeState>();
  private readonly processes = new ProcessGroups();

  async capabilities(): Promise<Record<string, unknown>> {
    return { resume: true, interrupt: true, steer: "native", permissionCallback: true, compactionEvent: true, structuredOutput: true, nativeSandbox: true, imageInput: true, usageReporting: "cost", sdk_version: "0.3.331", tested_cli: "2.1.331" };
  }

  async open(spec: SessionSpec): Promise<SessionHandle> {
    const state: ClaudeState = {
      spec, input: new AsyncQueue<SDKUserMessage>(), events: new AsyncQueue<EngineEvent>(), text: "", costSeen: 0,
      resumed: Boolean(spec.engineSessionRef), streamedInMessage: false, toolNames: new Map(), approvals: new Map(), compactWaiters: [],
    };
    this.states.set(spec.sessionId, state);
    return { sessionId: spec.sessionId, ...(spec.engineSessionRef ? { engineSessionRef: spec.engineSessionRef } : {}) };
  }

  async sendTurn(handle: SessionHandle, input: TurnInput): Promise<TurnReceipt> {
    const state = this.require(handle);
    resetClaudeMessageState(state);
    const warm = Boolean(state.query);
    if (!state.query) this.start(state, input);
    if (!state.query) throw new Error("Claude query did not start");
    state.input.push(this.message(input));
    if (warm) state.events.push({ type: "turn.started", turnId: input.messageId });
    return { accepted: true, delivery: "native" };
  }

  async steer(handle: SessionHandle, text: string): Promise<TurnReceipt> {
    const state = this.require(handle);
    if (!state.query) return { accepted: false, delivery: "queued", reason: "STEER_UNSUPPORTED" };
    state.input.push({ ...this.message({ text, messageId: `steer-${Date.now()}` }), priority: "now" });
    return { accepted: true, delivery: "native" };
  }

  async interrupt(handle: SessionHandle): Promise<void> {
    await this.require(handle).query?.interrupt();
  }

  async respond(handle: SessionHandle, requestId: string, decision: unknown): Promise<void> {
    const state = this.require(handle);
    const resolve = state.approvals.get(requestId);
    if (!resolve) throw new Error(`Approval not found: ${requestId}`);
    state.approvals.delete(requestId);
    resolve(decision);
  }

  async suspend(handle: SessionHandle): Promise<void> {
    const state = this.require(handle);
    state.closing = true;
    state.spec.engineSessionRef = state.ref ?? state.spec.engineSessionRef;
    for (const waiter of state.compactWaiters.splice(0)) waiter.reject(new Error("Claude session suspended"));
    drainClaudeApprovals(state, "Claude session suspended");
    state.query?.close();
    state.query = undefined;
    state.input.close();
    state.events.close();
    state.input = new AsyncQueue<SDKUserMessage>();
  }

  async resume(ref: string, spec: SessionSpec): Promise<SessionHandle> {
    return this.open({ ...spec, engineSessionRef: ref });
  }

  async updateConfig(handle: SessionHandle, patch: { model?: string; effort?: string; access?: "write" | "read_only" }): Promise<boolean> {
    const state = this.require(handle);
    if (patch.effort !== undefined && patch.effort !== state.spec.effort) return false;
    if (patch.access !== undefined && patch.access !== state.spec.access && state.spec.role !== "interactive") return false;
    if (patch.model !== undefined && patch.model !== state.spec.model) {
      if (state.query) await (state.query as unknown as { setModel?: (model: string) => Promise<void> }).setModel?.(patch.model);
      state.spec.model = patch.model;
    }
    if (patch.access !== undefined) state.spec.access = patch.access;
    return true;
  }

  async compact(handle: SessionHandle, options?: { focus?: string }): Promise<{ summary?: string; native: true }> {
    const state = this.require(handle);
    state.lastCompactSummary = undefined;
    let entry!: { resolve: (summary?: string) => void; reject: (err: Error) => void };
    const wait = new Promise<string | undefined>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Claude compact timed out")), 90_000);
      timer.unref();
      entry = {
        resolve: (summary) => { clearTimeout(timer); resolve(summary); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      };
      state.compactWaiters.push(entry);
    });
    try {
      await this.sendTurn(handle, { text: formatClaudeCompactCommand(options?.focus), messageId: randomUUID() });
    } catch (error) {
      const index = state.compactWaiters.indexOf(entry);
      if (index >= 0) state.compactWaiters.splice(index, 1);
      entry.reject(error instanceof Error ? error : new Error(String(error)));
      await wait.catch(() => undefined);
      throw error;
    }
    const summary = await wait;
    return { ...(summary ? { summary } : {}), native: true };
  }

  async close(handle: SessionHandle): Promise<void> {
    const state = this.states.get(handle.sessionId);
    if (!state) return;
    state.closing = true;
    for (const waiter of state.compactWaiters.splice(0)) waiter.reject(new Error("Claude session closed"));
    drainClaudeApprovals(state, "Claude session closed");
    state.query?.close();
    state.query = undefined;
    state.input.close();
    state.events.close();
    await this.processes.terminate(handle.sessionId);
    this.states.delete(handle.sessionId);
  }

  async *events(handle: SessionHandle): AsyncIterable<EngineEvent> {
    yield* this.require(handle).events;
  }

  private start(state: ClaudeState, input: TurnInput): void {
    resetClaudeMessageState(state);
    state.resumed = Boolean(state.spec.engineSessionRef);
    const claudeBinary = findSystemBinary("claude", state.spec.command);
    if (!claudeBinary) {
      throw new Error("未检测到 Claude Code CLI，请先安装 Claude Code 或在「设置 → 引擎」中指定路径");
    }
    const env = state.spec.mcpToolTimeoutSec && !state.spec.env.MCP_TOOL_TIMEOUT
      ? { ...state.spec.env, MCP_TOOL_TIMEOUT: String(state.spec.mcpToolTimeoutSec * 1000) }
      : state.spec.env;
    const mcpServers = toClaudeMcpServers(
      state.spec.externalMcpServers ?? [],
      state.spec.mcpUrl && state.spec.mcpToken ? { url: state.spec.mcpUrl, token: state.spec.mcpToken } : undefined,
      env,
    );
    const options: Options = {
      pathToClaudeCodeExecutable: claudeBinary,
      cwd: state.spec.cwd,
      env,
      ...(state.spec.model ? { model: state.spec.model } : {}),
      ...(state.spec.effort ? { effort: state.spec.effort as Options["effort"] } : {}),
      ...(state.ref || state.spec.engineSessionRef ? { resume: state.ref ?? state.spec.engineSessionRef } : {}),
      systemPrompt: { type: "preset", preset: "claude_code", append: state.spec.systemPrompt },
      settingSources: ["user", "project"],
      ...buildClaudeAccessOptions(state.spec),
      permissionPrompts: "host",
      includePartialMessages: true,
      includeHookEvents: true,
      ...(state.spec.role === "interactive" ? { promptSuggestions: true } : {}),
      verbatimPrompts: true,
      mcpServersDelivery: "initialize",
      ...(input.outputSchema ? { outputFormat: { type: "json_schema" as const, schema: input.outputSchema as Record<string, unknown> } } : {}),
      ...(input.maxTurns ? { maxTurns: input.maxTurns } : {}),
      ...(input.maxBudgetUsd ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      spawnClaudeCodeProcess: (spawn) => {
        const child = this.processes.spawn(state.spec.sessionId, spawn.command, spawn.args, { cwd: spawn.cwd ?? state.spec.cwd, env: spawn.env, sandbox: state.spec.sandbox });
        if (child.pid) state.spec.onProcess?.(child.pid);
        return child as unknown as SpawnedProcess;
      },
      canUseTool: (name, toolInput, options) => this.permission(state, name, toolInput, options),
      onUserDialog: async (request) => {
        const requestId = `dialog-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const decision = await this.ask(state, requestId, "question", normalizeGenericQuestion({ source: "claude_dialog", ...request })) as { approved?: boolean; value?: unknown };
        return decision.approved ? { behavior: "completed", result: decision.value } : { behavior: "cancelled" };
      },
      onElicitation: async (request, { requestId }) => {
        const normalized = normalizeElicitationToQuestion(request);
        const decision = await this.ask(state, requestId, "question", normalized);
        return buildElicitationResponse(normalized, decision) as ElicitationResult;
      },
      supportedDialogKinds: ["refusal_fallback_prompt"],
      hooks: {
        PreCompact: [{ hooks: [async () => { state.events.push({ type: "turn.status", phase: "compacting" }); return {}; }] }],
        PostCompact: [{ hooks: [async (hook) => {
          const summary = extractPostCompactSummary(hook);
          state.lastCompactSummary = summary;
          for (const waiter of state.compactWaiters.splice(0)) waiter.resolve(summary);
          state.events.push({ type: "context.compacted", ...(summary ? { summary } : {}) });
          return {};
        }] }],
        PreToolUse: [{ hooks: [async (hook) => this.preTool(state, hook)] }],
      },
    };
    state.closing = false;
    state.query = query({ prompt: state.input, options });
    void this.pump(state, state.query);
  }

  private async pump(state: ClaudeState, active: Query): Promise<void> {
    let failed = false;
    try {
      for await (const message of active) this.onMessage(state, message);
    } catch (error) {
      failed = true;
      for (const waiter of state.compactWaiters.splice(0)) waiter.reject(error instanceof Error ? error : new Error(String(error)));
      drainClaudeApprovals(state, "Claude query failed");
      if (!state.closing) state.events.push({ type: "turn.failed", kind: "engine_error", message: errorMessage(error) });
    } finally {
      if (state.query === active) {
        state.spec.engineSessionRef = state.ref ?? state.spec.engineSessionRef;
        state.query = undefined;
        state.input.close();
        state.input = new AsyncQueue<SDKUserMessage>();
      }
      if (!failed) {
        for (const waiter of state.compactWaiters.splice(0)) waiter.reject(new Error("Claude query stream closed"));
        drainClaudeApprovals(state, "Claude query stream closed");
        if (!state.closing) state.events.push({ type: "turn.failed", kind: "process_exit", message: "Claude query stream closed unexpectedly" });
      }
    }
  }

  private onMessage(state: ClaudeState, message: SDKMessage): void {
    applyClaudeSdkMessage(state, message);
  }

  private message(input: TurnInput): SDKUserMessage {
    return { type: "user", message: { role: "user", content: buildClaudeUserContent(input) }, parent_tool_use_id: null, client_composed: true, ...(input.messageId.includes("-") ? { uuid: input.messageId as NonNullable<SDKUserMessage["uuid"]> } : {}) };
  }

  private permission(state: ClaudeState, name: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2]): ReturnType<CanUseTool> {
    return handleClaudeCanUseTool((requestId, kind, detail) => this.ask(state, requestId, kind, detail), name, input, options);
  }

  private async preTool(state: ClaudeState, hook: HookInput): Promise<Record<string, unknown>> {
    if (hook.hook_event_name !== "PreToolUse") return {};
    const input = hook.tool_input as Record<string, unknown>;
    const file = [input.file_path, input.path, input.notebook_path].find((value): value is string => typeof value === "string");
    if (isReadOnlyToolName(hook.tool_name)) {
      if (file) {
        const forbidden = isForbiddenWorkspacePath(resolve(state.spec.cwd, file));
        if (forbidden) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: { behavior: "deny", message: forbidden } } };
      }
      return {};
    }
    if (state.spec.access === "read_only") {
      if (hook.tool_name === "AskUserQuestion") return {};
      if (isNonMutatingImageTool(hook.tool_name, input)) return {};
      if ((hook.tool_name === "Bash" || hook.tool_name === "PowerShell") && state.spec.role === "collab:deliverer") return {};
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: { behavior: "deny", message: "Read-only mode prohibits mutating tools" } } };
    }
    if (file) {
      const absolute = resolve(state.spec.cwd, file);
      if (!isWithinDirectory(state.spec.cwd, absolute)) {
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: { behavior: "deny", message: `Path outside worker scope: ${file}` } } };
      }
    }
    return {};
  }

  private async ask(state: ClaudeState, requestId: string, kind: string, detail: unknown): Promise<unknown> {
    state.events.push({ type: kind === "question" ? "question.asked" : "approval.requested", requestId, kind, detail });
    return new Promise((resolve) => state.approvals.set(requestId, resolve));
  }

  private require(handle: SessionHandle): ClaudeState {
    const state = this.states.get(handle.sessionId);
    if (!state) throw new Error(`Claude session not found: ${handle.sessionId}`);
    return state;
  }
}

export function buildClaudeAccessOptions(spec: Pick<SessionSpec, "access"> & { role?: string }): Pick<Options, "permissionMode" | "allowedTools" | "disallowedTools"> {
  if (spec.role === "interactive") return { permissionMode: "default" };
  if (spec.access === "read_only") {
    return { permissionMode: "default", allowedTools: ["Read", "Glob", "Grep"], disallowedTools: ["Edit", "Write", "MultiEdit", "NotebookEdit"] };
  }
  return { permissionMode: "default" };
}

export async function handleClaudeCanUseTool(
  ask: (requestId: string, kind: "permission" | "question", detail: unknown) => Promise<unknown>,
  name: string,
  input: Record<string, unknown>,
  options: Parameters<CanUseTool>[2],
): ReturnType<CanUseTool> {
  if (name === "AskUserQuestion") {
    const normalized = normalizeClaudeAskUserQuestion(input);
    const decision = await ask(options.requestId, "question", normalized);
    return buildClaudeAskUserQuestionResponse(normalized, input, decision);
  }
  const decision = await ask(options.requestId, "permission", { tool: name, input, title: options.title, blockedPath: options.blockedPath }) as { approved?: boolean; reason?: string };
  if (decision.approved) return { behavior: "allow" };
  return { behavior: "deny", message: decision.reason ?? "Denied by Tomia policy" };
}

export function applyClaudeSdkMessage(state: ClaudeMessageState, message: SDKMessage): void {
  if (message.type === "system" && message.subtype === "init") {
    state.ref = message.session_id;
    state.events.push({ type: "session.opened", ref: state.ref });
  } else if (message.type === "system" && message.subtype === "api_retry") {
    const reason = message.no_response
      ? `no response after ${Math.round(message.no_response.waited_ms / 1000)}s`
      : String(message.error ?? "api_error");
    state.events.push({
      type: "turn.retrying",
      attempt: message.attempt,
      maxAttempts: message.max_retries,
      retryDelayMs: message.retry_delay_ms,
      ...(typeof message.error_status === "number" ? { errorStatus: message.error_status } : {}),
      message: reason,
    });
  } else if (message.type === "stream_event") {
    if (message.parent_tool_use_id === null && message.event.type === "content_block_delta") {
      const delta = message.event.delta;
      if (delta.type === "text_delta" && delta.text) {
        state.streamedInMessage = true;
        state.text += delta.text;
        state.events.push({ type: "message.delta", text: delta.text });
      } else if (delta.type === "thinking_delta") {
        const thinking = (delta as { thinking?: unknown }).thinking;
        if (typeof thinking === "string" && thinking) {
          state.streamedThinking = true;
          state.events.push({ type: "reasoning.delta", text: thinking });
        }
      }
    }
  } else if (message.type === "assistant") {
    if (message.parent_tool_use_id === null) state.lastAssistant = { model: message.message.model, usage: message.message.usage };
    for (const block of message.message.content) {
      if (block.type === "text" && !state.streamedInMessage && block.text) {
        state.text += block.text;
        if (message.parent_tool_use_id === null) state.events.push({ type: "message.delta", text: block.text });
      }
      if (block.type === "thinking" && !state.streamedThinking) {
        const thinking = (block as { thinking?: unknown }).thinking;
        if (typeof thinking === "string" && thinking) state.events.push({ type: "reasoning.completed", text: thinking });
      }
      const imageBlock = block as { type?: unknown; source?: unknown };
      if (imageBlock.type === "image" && typeof imageBlock.source === "object" && imageBlock.source !== null) {
        const source = imageBlock.source as { type?: unknown; data?: unknown; media_type?: unknown };
        if (source.type === "base64" && typeof source.data === "string") {
          state.events.push({ type: "message.image", mimeType: String(source.media_type ?? "image/png"), data: source.data });
        }
      }
      if (block.type === "tool_use") {
        state.toolNames.set(block.id, block.name);
        state.events.push({ type: "tool.started", name: block.name, input: block.input, toolCallId: block.id });
      }
    }
    state.streamedInMessage = false;
    state.streamedThinking = false;
  } else if (message.type === "user") {
    const content = message.message.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block !== "object" || block === null || (block as { type?: unknown }).type !== "tool_result") continue;
        const resultBlock = block as { tool_use_id?: unknown; content?: unknown };
        const toolUseId = typeof resultBlock.tool_use_id === "string" ? resultBlock.tool_use_id : undefined;
        const name = (toolUseId ? state.toolNames.get(toolUseId) : undefined) ?? "tool";
        if (toolUseId) state.toolNames.delete(toolUseId);
        if (Array.isArray(resultBlock.content)) {
          for (const part of resultBlock.content) {
            if (!part || typeof part !== "object") continue;
            const imagePart = part as { type?: unknown; source?: unknown };
            if (imagePart.type !== "image" || typeof imagePart.source !== "object" || imagePart.source === null) continue;
            const source = imagePart.source as { type?: unknown; data?: unknown; media_type?: unknown };
            if (source.type === "base64" && typeof source.data === "string") {
              state.events.push({ type: "message.image", mimeType: String(source.media_type ?? "image/png"), data: source.data });
            }
          }
        }
        const output = message.tool_use_result !== undefined ? message.tool_use_result : resultBlock.content;
        state.events.push({ type: "tool.completed", name, output, ...(toolUseId ? { toolCallId: toolUseId } : {}) });
      }
    }
  } else if (message.type === "result") {
    const usage = claudeResultUsage(state, message);
    if (usage) state.events.push({ type: "usage.reported", usage });
    const success = message.subtype === "success";
    state.events.push({ type: "message.completed", text: success ? message.result : state.text, ...(success && message.structured_output !== undefined ? { structured: message.structured_output } : {}) });
    if (success && !message.is_error) state.events.push({ type: "turn.completed", outcome: "done" });
    else {
      const kind = message.subtype === "error_max_budget_usd" ? "budget_exhausted" : message.subtype === "error_max_structured_output_retries" ? "invalid_structured_output" : "engine_error";
      state.events.push({ type: "turn.failed", kind, message: success ? message.result : message.errors.join("\n") || message.subtype });
    }
    for (const waiter of state.compactWaiters.splice(0)) {
      if (message.is_error) waiter.reject(new Error(("errors" in message ? message.errors.join("\n") : "") || message.subtype));
      else waiter.resolve(state.lastCompactSummary);
    }
    resetClaudeMessageState(state);
  } else if (message.type === "prompt_suggestion" && typeof message.suggestion === "string" && message.suggestion.trim()) {
    state.events.push({ type: "prompt.suggestion", suggestion: message.suggestion.trim() });
  } else if (message.type === "rate_limit_event" && message.rate_limit_info.status === "rejected") {
    const rawReset = message.rate_limit_info.resetsAt;
    const resetAt = typeof rawReset === "number" && Number.isFinite(rawReset)
      ? new Date(rawReset < 1e12 ? rawReset * 1000 : rawReset).toISOString()
      : undefined;
    const reason = typeof message.rate_limit_info.rateLimitType === "string" ? message.rate_limit_info.rateLimitType : undefined;
    state.events.push({ type: "rate_limited", ...(resetAt ? { resetAt } : {}), ...(reason ? { message: reason } : {}) });
  }
}

function drainClaudeApprovals(state: Partial<Pick<ClaudeState, "approvals">>, reason: string): void {
  if (!state.approvals) return;
  for (const resolveApproval of state.approvals.values()) resolveApproval({ approved: false, reason });
  state.approvals.clear();
}

function resetClaudeMessageState(state: ClaudeMessageState): void {
  state.text = "";
  state.streamedInMessage = false;
  state.streamedThinking = false;
  state.toolNames.clear();
}

export function claudeResultUsage(state: ClaudeMessageState, message: Extract<SDKMessage, { type: "result" }>): Usage | undefined {
  const cost = Object.values(message.modelUsage).reduce((sum, item) => sum + item.costUSD, 0);
  const delta = Math.max(0, cost - state.costSeen);
  state.costSeen = cost;
  const context = claudeContextUsage(state.lastAssistant, message.modelUsage);
  const raw = message.usage as Record<string, unknown>;
  const uncached = Number(raw.input_tokens ?? 0);
  const cached = Number(raw.cache_read_input_tokens ?? 0);
  const cacheWrite = Number(raw.cache_creation_input_tokens ?? 0);
  const usage = { input_tokens: uncached + cached + cacheWrite, output_tokens: Number(raw.output_tokens ?? 0), cached_input_tokens: cached, cache_write_input_tokens: cacheWrite, ...context };
  if (state.resumed) { state.resumed = false; return { ...usage, cost_usd: 0 }; }
  return { ...usage, cost_usd: delta };
}

export function buildClaudeUserContent(input: TurnInput): SDKUserMessage["message"]["content"] {
  if (!input.images?.length) return input.text;
  return [
    ...input.images.map((image) => ({
      type: "image" as const,
      source: { type: "base64" as const, media_type: image.mime_type, data: readFileSync(image.local_path).toString("base64") },
    })),
    { type: "text" as const, text: input.text },
  ];
}

export function claudeContextUsage(last: ClaudeAssistantUsage | undefined, modelUsage: ClaudeModelUsage): Pick<Usage, "context_tokens" | "context_window"> {
  const entries = Object.entries(modelUsage);
  const window = (last ? modelUsage[last.model] : undefined)?.contextWindow ?? (entries.length === 1 ? entries[0]![1].contextWindow : undefined);
  const u = last?.usage;
  return {
    ...(u ? { context_tokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + u.output_tokens } : {}),
    ...(window ? { context_window: window } : {}),
  };
}

export function formatClaudeCompactCommand(focus?: string): string {
  return focus?.trim() ? `/compact ${focus.trim()}` : "/compact";
}

export function extractPostCompactSummary(hook: unknown): string | undefined {
  if (typeof hook !== "object" || hook === null) return undefined;
  const summary = (hook as Record<string, unknown>).compact_summary;
  return typeof summary === "string" && summary.trim() ? summary.trim() : undefined;
}
