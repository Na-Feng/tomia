import type { ChildProcess } from "node:child_process";
import type { EngineAdapter, EngineEvent, SessionHandle, SessionSpec, TurnInput, TurnReceipt, Usage } from "../types.js";
import { errorMessage } from "../log.js";
import { AsyncQueue } from "./util.js";
import { RpcProcess } from "./rpc.js";
import { findSystemBinary } from "./engine-binaries.js";
import { processSupervisor } from "../process-supervisor.js";
import { runCommand } from "../git.js";
import { TOMIA_VERSION } from "../version.js";
import { buildCodexUserInputResponse, buildElicitationResponse, normalizeCodexUserInput, normalizeElicitationToQuestion } from "./question-shared.js";

interface CodexState {
  spec: SessionSpec;
  ref?: string;
  turnId?: string;
  retryAttempt?: number;
  process?: ChildProcess;
  rpc?: RpcProcess;
  events: AsyncQueue<EngineEvent>;
  text: string;
  approvals: Map<string, (decision: unknown) => void>;
  closing: boolean;
}

type RecordValue = Record<string, unknown>;

export class CodexAdapter implements EngineAdapter {
  readonly engine = "codex" as const;
  private readonly states = new Map<string, CodexState>();

  async capabilities(): Promise<Record<string, unknown>> {
    let detectedVersion: string | undefined;
    const binary = findSystemBinary("codex");
    if (binary) {
      try {
        const result = await runCommand(binary, ["--version"], process.cwd(), {}, 3000);
        if (result.code === 0 && result.stdout.trim()) detectedVersion = result.stdout.trim();
      } catch { /* codex binary unavailable */ }
    }
    return {
      resume: true, interrupt: true, steer: "native", permissionCallback: true, compactionEvent: true,
      structuredOutput: true, nativeSandbox: true, imageInput: true, usageReporting: "tokens",
      ...(detectedVersion ? { detected_version: detectedVersion } : {}),
      tested_version: "codex-cli 0.172.0",
    };
  }

  async open(spec: SessionSpec): Promise<SessionHandle> {
    this.states.set(spec.sessionId, { spec, events: new AsyncQueue<EngineEvent>(), text: "", approvals: new Map(), closing: false });
    return { sessionId: spec.sessionId, ...(spec.engineSessionRef ? { engineSessionRef: spec.engineSessionRef } : {}) };
  }

  async sendTurn(handle: SessionHandle, input: TurnInput): Promise<TurnReceipt> {
    const state = this.require(handle);
    await this.ensureProcess(state);
    const rpc = state.rpc;
    if (!rpc) throw new Error("Codex RPC did not start");
    if (!state.ref) {
      const response = await rpc.request("thread/start", this.threadParams(state)) as { thread: { id: string } };
      state.ref = response.thread.id;
      state.events.push({ type: "session.opened", ref: state.ref });
    }
    const response = await rpc.request("turn/start", {
      threadId: state.ref,
      input: buildCodexTurnInput(input),
      cwd: state.spec.cwd,
      approvalPolicy: state.spec.access === "read_only" ? "never" : "on-request",
      sandboxPolicy: state.spec.access === "read_only" ? { type: "readOnly", networkAccess: false } : { type: "workspaceWrite", networkAccess: true, writableRoots: [state.spec.cwd] },
      ...(state.spec.model ? { model: state.spec.model } : {}),
      ...(state.spec.effort ? { effort: state.spec.effort } : {}),
      ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
    }) as { turn: { id: string } };
    state.turnId = response.turn.id;
    state.text = "";
    return { accepted: true, turnId: state.turnId, delivery: "native" };
  }

  async steer(handle: SessionHandle, text: string): Promise<TurnReceipt> {
    const state = this.require(handle);
    if (!state.ref || !state.turnId) return { accepted: false, delivery: "queued", reason: "NO_ACTIVE_TURN" };
    const response = await state.rpc?.request("turn/steer", { threadId: state.ref, expectedTurnId: state.turnId, input: [{ type: "text", text }] }) as { turnId: string };
    return { accepted: true, turnId: response.turnId, delivery: "native" };
  }

  async interrupt(handle: SessionHandle): Promise<void> {
    const state = this.require(handle);
    if (state.ref && state.turnId) await state.rpc?.request("turn/interrupt", { threadId: state.ref, turnId: state.turnId });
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
    await state.rpc?.terminate("codex_suspend");
    state.rpc?.close();
    state.process = undefined;
    state.rpc = undefined;
    state.spec.engineSessionRef = state.ref;
    state.ref = undefined;
    state.events.close();
    state.rpc = undefined;
    state.process = undefined;
    state.turnId = undefined;
  }

  async resume(ref: string, spec: SessionSpec): Promise<SessionHandle> {
    const handle = await this.open({ ...spec, engineSessionRef: ref });
    this.require(handle).ref = ref;
    return handle;
  }

  async updateConfig(handle: SessionHandle, patch: { model?: string; effort?: string; access?: "write" | "read_only" }): Promise<boolean> {
    const state = this.require(handle);
    if (patch.model !== undefined) state.spec.model = patch.model;
    if (patch.effort !== undefined) state.spec.effort = patch.effort;
    if (patch.access !== undefined) state.spec.access = patch.access;
    return true;
  }

  async compact(handle: SessionHandle): Promise<{ summary?: string; native: true }> {
    const state = this.require(handle);
    if (!state.rpc && (state.spec.engineSessionRef || state.ref)) await this.ensureProcess(state);
    if (!state.rpc || !state.ref) throw new Error("Codex thread is not open");
    await state.rpc.request("thread/compact/start", { threadId: state.ref });
    return { native: true };
  }

  async close(handle: SessionHandle): Promise<void> {
    const state = this.states.get(handle.sessionId);
    if (!state) return;
    state.closing = true;
    await state.rpc?.terminate("codex_close");
    state.rpc?.close();
    state.process = undefined;
    state.events.close();
    this.states.delete(handle.sessionId);
  }

  async *events(handle: SessionHandle): AsyncIterable<EngineEvent> {
    yield* this.require(handle).events;
  }

  private async ensureProcess(state: CodexState): Promise<void> {
    if (state.rpc) return;
    const binary = findSystemBinary("codex", state.spec.command);
    if (!binary) {
      throw new Error("未检测到 Codex CLI，请先运行 npm install -g @openai/codex 或在「设置 → 引擎」中指定路径");
    }
    const args = state.spec.args ?? ["app-server", "--stdio"];
    const env = { ...state.spec.env, ...(state.spec.mcpToken ? { TOMIA_SESSION_TOKEN: state.spec.mcpToken } : {}) };
    const child = processSupervisor.spawn(binary, args, state.spec.cwd, env);
    state.process = child;
    if (child.pid) state.spec.onProcess?.(child.pid);
    state.rpc = new RpcProcess(child, (method, params) => this.onRequest(state, method, params), (method, params) => this.onNotification(state, method, params), (error) => {
      if (!state.closing) state.events.push({ type: "turn.failed", kind: "process_exit", message: errorMessage(error) });
    });
    await state.rpc.request("initialize", { clientInfo: { name: "tomia", title: "Tomia", version: TOMIA_VERSION }, capabilities: { experimentalApi: true } });
    state.rpc.notify("initialized", {});
    if (state.spec.engineSessionRef) {
      const resumed = await state.rpc.request("thread/resume", {
        threadId: state.spec.engineSessionRef, cwd: state.spec.cwd, excludeTurns: true,
        baseInstructions: state.spec.systemPrompt, sandbox: state.spec.access === "read_only" ? "read-only" : "workspace-write",
      }) as { thread: { id: string } };
      state.ref = resumed.thread.id;
      state.events.push({ type: "session.opened", ref: state.ref });
    }
  }

  private threadParams(state: CodexState): RecordValue {
    return {
      cwd: state.spec.cwd,
      model: state.spec.model ?? null,
      approvalPolicy: state.spec.access === "read_only" ? "never" : "on-request",
      sandbox: state.spec.access === "read_only" ? "read-only" : "workspace-write",
      baseInstructions: state.spec.systemPrompt,
      developerInstructions: null,
      ...(state.spec.mcpUrl ? {
        config: {
          mcp_servers: {
            tomia: {
              url: state.spec.mcpUrl,
              bearer_token_env_var: "TOMIA_SESSION_TOKEN",
              enabled: true,
              required: state.spec.role !== "interactive",
              startup_timeout_sec: 10,
              ...(state.spec.mcpToolTimeoutSec ? { tool_timeout_sec: state.spec.mcpToolTimeoutSec } : {}),
            },
          },
        },
      } : {}),
    };
  }

  private async onRequest(state: CodexState, method: string, params: unknown): Promise<unknown> {
    return handleCodexServerRequest((requestId, kind, detail) => this.ask(state, requestId, kind, detail), method, params);
  }

  private onNotification(state: CodexState, method: string, params: unknown): void {
    applyCodexNotification(state, method, params);
  }

  private async ask(state: CodexState, requestId: string, kind: string, detail: unknown): Promise<unknown> {
    state.events.push({ type: kind === "question" ? "question.asked" : "approval.requested", requestId, kind, detail });
    return new Promise((resolve) => state.approvals.set(requestId, resolve));
  }

  private require(handle: SessionHandle): CodexState {
    const state = this.states.get(handle.sessionId);
    if (!state) throw new Error(`Codex session not found: ${handle.sessionId}`);
    return state;
  }
}

export function applyCodexNotification(state: { turnId?: string; retryAttempt?: number; text: string; events: AsyncQueue<EngineEvent> }, method: string, params: unknown): void {
    const value = params as RecordValue;
    if (method === "turn/started") {
      const turn = value.turn as RecordValue | undefined;
      state.turnId = String(turn?.id ?? value.turnId ?? "");
      state.retryAttempt = 0;
      state.events.push({ type: "turn.started", turnId: state.turnId });
    } else if (method === "item/agentMessage/delta") {
      const delta = String(value.delta ?? "");
      state.retryAttempt = 0;
      state.text += delta;
      state.events.push({ type: "message.delta", text: delta });
    } else if (method === "item/started") {
      const item = value.item as RecordValue;
      state.retryAttempt = 0;
      if (isToolItem(item)) state.events.push({ type: "tool.started", name: String(item.type), input: item, ...(item.id ? { toolCallId: String(item.id) } : {}) });
    } else if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      const delta = String(value.delta ?? "");
      if (delta) state.events.push({ type: "reasoning.delta", text: delta });
    } else if (method === "item/commandExecution/outputDelta") {
      const delta = String(value.delta ?? "");
      if (delta) state.events.push({ type: "tool.output", name: "commandExecution", ...(value.itemId ? { toolCallId: String(value.itemId) } : {}), delta });
    } else if (method === "item/completed") {
      const item = value.item as RecordValue;
      if (item.type === "reasoning") {
        const text = Array.isArray(item.summary) ? item.summary.map(String).join("\n") : typeof item.text === "string" ? item.text : undefined;
        state.events.push({ type: "reasoning.completed", ...(text ? { text } : {}) });
      } else if (item.type === "imageGenerationCall" && typeof item.result === "string" && item.result) {
        state.events.push({ type: "message.image", mimeType: "image/png", data: item.result });
      } else if (item.type === "agentMessage") {
        if (Array.isArray(item.content)) {
          for (const block of item.content) {
            if (!block || typeof block !== "object") continue;
            const image = block as RecordValue;
            if ((image.type === "image" || image.type === "output_image") && typeof image.data === "string" && image.data) {
              state.events.push({ type: "message.image", mimeType: String(image.mimeType ?? image.mime_type ?? "image/png"), data: image.data });
            } else if ((image.type === "image" || image.type === "output_image") && typeof image.b64_json === "string" && image.b64_json) {
              state.events.push({ type: "message.image", mimeType: String(image.mimeType ?? image.mime_type ?? "image/png"), data: image.b64_json });
            }
          }
        }
        state.text = String(item.text ?? state.text);
        state.events.push({ type: "message.completed", text: state.text });
      } else if (item.type === "contextCompaction") {
        state.events.push({ type: "context.compacted" });
      } else if (isToolItem(item)) {
        state.events.push({ type: "tool.completed", name: String(item.type), output: item, ...(item.id ? { toolCallId: String(item.id) } : {}) });
      }
    } else if (method === "thread/compacted") {
      state.events.push({ type: "context.compacted" });
    } else if (method === "thread/tokenUsage/updated") {
      state.events.push({ type: "usage.reported", usage: mapCodexTokenUsage(value.tokenUsage as RecordValue) });
    } else if (method === "turn/completed") {
      const turn = value.turn as RecordValue;
      const status = String(turn.status);
      state.turnId = undefined;
      state.retryAttempt = 0;
      if (status === "completed") state.events.push({ type: "turn.completed", outcome: "done" });
      else if (status === "interrupted") state.events.push({ type: "turn.completed", outcome: "interrupted" });
      else state.events.push({ type: "turn.failed", kind: "engine_error", message: extractCodexErrorDetail(turn.error ?? turn).message });
    } else if (method === "error") {
      const detail = extractCodexErrorDetail(value.error ?? value);
      if (value.willRetry === true) {
        state.retryAttempt = (state.retryAttempt ?? 0) + 1;
        state.events.push({
          type: "turn.retrying",
          attempt: state.retryAttempt,
          ...(detail.errorStatus !== undefined ? { errorStatus: detail.errorStatus } : {}),
          message: detail.message,
        });
      } else {
        state.retryAttempt = 0;
        state.events.push({ type: "turn.failed", kind: "engine_error", message: detail.message });
      }
    }
  }

function extractCodexErrorDetail(error: unknown): { message: string; errorStatus?: number } {
  if (typeof error === "string") return { message: error };
  if (!isRecord(error)) return { message: String(error ?? "Codex error") };
  const msg = nonEmptyString(error.message);
  const extra = nonEmptyString(error.additionalDetails);
  const message = msg && extra && !msg.includes(extra) ? `${msg} (${extra})` : (msg ?? extra ?? JSON.stringify(error));
  const status = findHttpStatus(error.codexErrorInfo) ?? findHttpStatus(error);
  return { message, ...(status !== undefined ? { errorStatus: status } : {}) };
}

function findHttpStatus(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of ["httpStatusCode", "http_status_code", "statusCode", "status"]) {
    const candidate = value[key];
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 100 && candidate < 600) return candidate;
  }
  for (const nested of Object.values(value)) {
    const found = findHttpStatus(nested);
    if (found !== undefined) return found;
  }
  return undefined;
}

export async function handleCodexServerRequest(
  ask: (requestId: string, kind: "permission" | "question", detail: unknown) => Promise<unknown>,
  method: string,
  params: unknown,
): Promise<unknown> {
  const detail = params as RecordValue;
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    const requestId = String(detail.approvalId ?? detail.itemId ?? `${method}-${Date.now()}`);
    const decision = await ask(requestId, "permission", { method, ...detail });
    return { decision: isApproved(decision) ? "accept" : "decline" };
  }
  if (method === "item/permissions/requestApproval") {
    const requestId = String(detail.itemId ?? `permission-${Date.now()}`);
    const decision = await ask(requestId, "permission", { method, ...detail });
    return { permissions: isApproved(decision) ? detail.permissions : { fileSystem: null, network: null }, scope: "turn" };
  }
  if (method === "item/tool/requestUserInput") {
    const requestId = String(detail.itemId ?? `question-${Date.now()}`);
    const normalized = normalizeCodexUserInput(detail);
    const decision = await ask(requestId, "question", normalized);
    return buildCodexUserInputResponse(normalized, decision);
  }
  if (method === "mcpServer/elicitation/request") {
    const requestId = String(detail.elicitationId ?? detail.itemId ?? `elicitation-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const mcpApproval = buildCodexMcpToolCallApproval(detail);
    if (mcpApproval) {
      const decision = await ask(requestId, "permission", { method, ...mcpApproval });
      return isApproved(decision) ? { action: "accept", content: {} } : { action: "decline" };
    }
    const normalized = normalizeElicitationToQuestion(detail);
    const decision = await ask(requestId, "question", normalized);
    return buildElicitationResponse(normalized, decision);
  }
  throw new Error(`Unsupported Codex server request: ${method}`);
}

const CODEX_MCP_TOOL_APPROVAL_RE = /^Allow the .+? MCP server to run tool "([^"]+)"\??$/i;
const CODEX_MCP_RUN_TOOL_RE = /\brun tool "([^"]+)"/i;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function hasEmptySchemaProperties(detail: RecordValue): boolean {
  const schema = isRecord(detail.requestedSchema) ? detail.requestedSchema : undefined;
  if (!schema) return true;
  const props = isRecord(schema.properties) ? schema.properties : undefined;
  return !props || Object.keys(props).length === 0;
}

function buildCodexMcpToolCallApproval(detail: RecordValue): RecordValue | undefined {
  const meta = isRecord(detail._meta) ? detail._meta : undefined;
  const message = nonEmptyString(detail.message);
  const strictMatch = message ? CODEX_MCP_TOOL_APPROVAL_RE.exec(message)?.[1] : undefined;
  const isToolApproval = meta?.codex_approval_kind === "mcp_tool_call"
    || (detail.mode === "form" && hasEmptySchemaProperties(detail) && Boolean(strictMatch));
  if (!isToolApproval) return undefined;
  const serverName = nonEmptyString(detail.serverName);
  const rawToolName = nonEmptyString(meta?.tool_name) ?? nonEmptyString(meta?.toolName)
    ?? nonEmptyString(detail.toolName) ?? nonEmptyString(detail.tool)
    ?? strictMatch ?? (message ? CODEX_MCP_RUN_TOOL_RE.exec(message)?.[1] : undefined);
  const tool = serverName && rawToolName
    ? `mcp__${serverName}__${rawToolName}`
    : (rawToolName ?? (serverName ? `mcp__${serverName}` : "mcp_tool_call"));
  const input = isRecord(meta?.tool_params) ? meta.tool_params : {};
  const description = nonEmptyString(meta?.tool_description);
  return {
    tool,
    input,
    ...(serverName ? { serverName } : {}),
    ...(rawToolName ? { toolName: rawToolName } : {}),
    ...(message ? { question: message, message } : {}),
    ...(description ? { description } : {}),
  };
}

function isToolItem(item: RecordValue): boolean {
  return ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch"].includes(String(item.type));
}

export function isApproved(decision: unknown): boolean {
  return decision === true || decision === "allow" || (typeof decision === "object" && decision !== null && Boolean((decision as RecordValue).approved));
}

export function buildCodexTurnInput(input: TurnInput): Array<Record<string, unknown>> {
  return [
    ...(input.images ?? []).map((image) => ({ type: "localImage", path: image.local_path })),
    { type: "text", text: input.text },
  ];
}

export function mapCodexTokenUsage(tokenUsage: RecordValue): Usage {
  const last = tokenUsage.last as RecordValue;
  const window = tokenUsage.modelContextWindow;
  const rawInput = Number(last.inputTokens ?? 0);
  const cached = Number(last.cachedInputTokens ?? 0);
  return {
    input_tokens: Math.max(rawInput, cached), output_tokens: Number(last.outputTokens ?? 0), cached_input_tokens: cached,
    ...(typeof last.totalTokens === "number" ? { context_tokens: last.totalTokens } : {}),
    ...(typeof window === "number" ? { context_window: window } : {}),
  };
}
