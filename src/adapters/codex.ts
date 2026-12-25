import type { ChildProcess } from "node:child_process";
import type { EngineAdapter, EngineEvent, SessionHandle, SessionSpec, TurnInput, TurnReceipt, Usage } from "../types.js";
import { errorMessage } from "../log.js";
import { AsyncQueue } from "./util.js";
import { RpcProcess } from "./rpc.js";
import { findSystemBinary } from "./engine-binaries.js";
import { runCommand } from "../git.js";
import { toCodexMcpServers } from "../external-mcp.js";
import { CodexAppServerPool, type CodexPoolLease } from "./codex-pool.js";
import { buildCodexUserInputResponse, buildElicitationResponse, normalizeCodexUserInput, normalizeElicitationToQuestion } from "./question-shared.js";

interface CodexState {
  spec: SessionSpec;
  ref?: string;
  turnId?: string;
  retryAttempt?: number;
  process?: ChildProcess;
  rpc?: RpcProcess;
  lease?: CodexPoolLease;
  events: AsyncQueue<EngineEvent>;
  text: string;
  approvals: Map<string, (decision: unknown) => void>;
  closing: boolean;
}

type RecordValue = Record<string, unknown>;

export class CodexAdapter implements EngineAdapter {
  readonly engine = "codex" as const;
  private readonly states = new Map<string, CodexState>();
  private readonly pool: CodexAppServerPool;

  constructor(pool?: CodexAppServerPool) {
    this.pool = pool ?? new CodexAppServerPool();
  }

  poolSize(): number {
    return this.pool.size();
  }

  async reapIdlePool(now = Date.now(), idleMs?: number): Promise<number> {
    return this.pool.reapIdle(now, idleMs);
  }

  async shutdownPool(): Promise<void> {
    await this.pool.shutdown();
  }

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
    const rpc = this.activeRpc(state);
    if (!rpc) throw new Error("Codex RPC did not start");
    if (!state.ref) {
      const response = await rpc.request("thread/start", this.threadParams(state)) as { thread: { id: string } };
      state.ref = response.thread.id;
      state.lease?.bindThread(state.ref);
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
    const response = await this.activeRpc(state)?.request("turn/steer", { threadId: state.ref, expectedTurnId: state.turnId, input: [{ type: "text", text }] }) as { turnId: string };
    return { accepted: true, turnId: response.turnId, delivery: "native" };
  }

  async interrupt(handle: SessionHandle): Promise<void> {
    const state = this.require(handle);
    if (state.ref && state.turnId) await this.activeRpc(state)?.request("turn/interrupt", { threadId: state.ref, turnId: state.turnId });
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
    for (const resolveApproval of state.approvals.values()) resolveApproval({ approved: false, reason: "Session suspended" });
    state.approvals.clear();
    this.releaseConnection(state);
    state.ref = undefined;
    state.turnId = undefined;
    state.events.close();
  }

  async resume(ref: string, spec: SessionSpec): Promise<SessionHandle> {
    const handle = await this.open({ ...spec, engineSessionRef: ref });
    const state = this.require(handle);
    try {
      await this.ensureProcess(state);
      return { sessionId: spec.sessionId, engineSessionRef: state.ref ?? ref };
    } catch (error) {
      state.closing = true;
      this.releaseConnection(state);
      state.events.close();
      this.states.delete(spec.sessionId);
      throw error;
    }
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
    if (!this.activeRpc(state) && (state.spec.engineSessionRef || state.ref)) await this.ensureProcess(state);
    const rpc = this.activeRpc(state);
    if (!rpc || !state.ref) throw new Error("Codex thread is not open");
    await rpc.request("thread/compact/start", { threadId: state.ref });
    return { native: true };
  }

  async close(handle: SessionHandle): Promise<void> {
    const state = this.states.get(handle.sessionId);
    if (!state) return;
    state.closing = true;
    for (const resolveApproval of state.approvals.values()) resolveApproval({ approved: false, reason: "Session closed" });
    state.approvals.clear();
    this.releaseConnection(state);
    state.events.close();
    this.states.delete(handle.sessionId);
  }

  async *events(handle: SessionHandle): AsyncIterable<EngineEvent> {
    yield* this.require(handle).events;
  }

  private activeRpc(state: CodexState): RpcProcess | undefined {
    if (state.rpc) return state.rpc;
    if (state.lease && !state.lease.entry.closed) return state.lease.entry.rpc;
    return undefined;
  }

  private releaseConnection(state: CodexState): void {
    if (state.lease) {
      state.lease.release(state.ref);
      state.lease = undefined;
    }
    if (state.rpc) {
      state.rpc.close();
      state.rpc = undefined;
    }
    state.process = undefined;
  }

  private async ensureProcess(state: CodexState): Promise<void> {
    if (this.activeRpc(state)) return;
    const lease = await this.pool.acquire(state.spec, {
      sessionId: state.spec.sessionId,
      onRequest: (method, params) => this.onRequest(state, method, params),
      onNotification: (method, params) => this.onNotification(state, method, params),
      onExit: (error) => {
        if (state.lease === lease) {
          state.spec.engineSessionRef = state.ref ?? state.spec.engineSessionRef;
          state.lease = undefined;
          state.process = undefined;
          state.turnId = undefined;
        }
        if (!state.closing) state.events.push({ type: "turn.failed", kind: "process_exit", message: errorMessage(error) });
      },
    });
    state.lease = lease;
    state.process = lease.entry.child;
    if (state.spec.engineSessionRef) {
      try {
        const resumed = await lease.entry.rpc.request("thread/resume", buildCodexResumeParams(state)) as { thread: { id: string } };
        state.ref = resumed.thread.id;
        lease.bindThread(state.ref);
        state.events.push({ type: "session.opened", ref: state.ref });
      } catch (error) {
        this.releaseConnection(state);
        throw error;
      }
    }
  }

  private threadParams(state: CodexState): RecordValue {
    return buildCodexThreadParams(state.spec);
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
    } else if (method === "turn/plan/updated") {
      const rawPlan = Array.isArray(value.plan) ? value.plan : [];
      const plan = rawPlan
        .filter((entry): entry is RecordValue => Boolean(entry && typeof entry === "object"))
        .map((entry) => ({
          step: String(entry.step ?? entry.content ?? entry.title ?? "").trim(),
          status: String(entry.status ?? "pending"),
        }))
        .filter((entry) => entry.step.length > 0);
      if (plan.length > 0) {
        const explanation = typeof value.explanation === "string" && value.explanation.trim() ? value.explanation.trim() : undefined;
        state.events.push({ type: "tool.started", name: "update_plan", toolCallId: "plan", input: { plan, ...(explanation ? { explanation } : {}) } });
        state.events.push({ type: "tool.completed", name: "update_plan", toolCallId: "plan", output: { ok: true } });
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

export function buildCodexThreadParams(spec: SessionSpec): RecordValue {
  const mcpServers = toCodexMcpServers(
    spec.externalMcpServers ?? [],
    spec.mcpUrl
      ? {
          url: spec.mcpUrl,
          required: spec.role !== "interactive",
          ...(spec.mcpToolTimeoutSec ? { timeoutSec: spec.mcpToolTimeoutSec } : {}),
        }
      : undefined,
  );
  return {
    cwd: spec.cwd,
    model: spec.model ?? null,
    approvalPolicy: spec.access === "read_only" ? "never" : "on-request",
    sandbox: spec.access === "read_only" ? "read-only" : "workspace-write",
    baseInstructions: null,
    developerInstructions: spec.systemPrompt || null,
    ...(mcpServers ? { config: { mcp_servers: mcpServers } } : {}),
  };
}

export function buildCodexResumeParams(state: { spec: SessionSpec }): RecordValue {
  return {
    ...buildCodexThreadParams(state.spec),
    threadId: state.spec.engineSessionRef,
    excludeTurns: true,
  };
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
