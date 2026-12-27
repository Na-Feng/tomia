import { Readable, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { client, methods, ndJsonStream, type ClientConnection } from "@agentclientprotocol/sdk";
import type { EngineAdapter, EngineEvent, SessionHandle, SessionSpec, TurnInput, TurnReceipt } from "../types.js";
import { processSupervisor } from "../process-supervisor.js";
import { errorMessage } from "../log.js";
import { TOMIA_VERSION } from "../version.js";
import { AsyncQueue, withTimeout } from "./util.js";
import { ACP_CLIENT_CAPABILITIES, ACP_CONNECT_TIMEOUT_MS, applyAcpSessionUpdate, handleAcpElicitation, buildAcpMcpServers, buildAcpPrompt, mapAcpPromptUsage, selectAcpPermissionOutcome, type RecordValue } from "./acp-shared.js";

export { mapAcpUsage } from "./acp-shared.js";

interface AcpState {
  spec: SessionSpec;
  child?: ChildProcess;
  connection?: ClientConnection;
  sessionId?: string;
  events: AsyncQueue<EngineEvent>;
  text: string;
  costSeen: number;
  toolNames: Map<string, string>;
  approvals: Map<string, (decision: unknown) => void>;
  closing: boolean;
  turnActive: boolean;
}

function failSession(): never {
  throw new Error("ACP session ID missing");
}

export class AcpAdapter implements EngineAdapter {
  readonly engine = "acp" as const;
  private readonly states = new Map<string, AcpState>();

  constructor(private readonly connectTimeoutMs = ACP_CONNECT_TIMEOUT_MS) {}

  async capabilities(): Promise<Record<string, unknown>> {
    return { resume: true, interrupt: true, steer: "none", permissionCallback: true, compactionEvent: true, structuredOutput: false, nativeSandbox: false, imageInput: true, usageReporting: "cost", tested_version: "2.12.0" };
  }

  async open(spec: SessionSpec): Promise<SessionHandle> {
    this.states.set(spec.sessionId, { spec, events: new AsyncQueue<EngineEvent>(), text: "", costSeen: 0, toolNames: new Map(), approvals: new Map(), closing: false, turnActive: false });
    return { sessionId: spec.sessionId, ...(spec.engineSessionRef ? { engineSessionRef: spec.engineSessionRef } : {}) };
  }

  async sendTurn(handle: SessionHandle, input: TurnInput): Promise<TurnReceipt> {
    const state = this.require(handle);
    await this.ensureConnection(state);
    if (!state.connection || !state.sessionId) throw new Error("ACP session did not start");
    state.text = "";
    state.toolNames.clear();
    state.turnActive = true;
    state.events.push({ type: "turn.started", turnId: input.messageId });
    void state.connection.agent.request(methods.agent.session.prompt, { sessionId: state.sessionId, prompt: buildAcpPrompt(input) })
      .then((response) => {
        state.turnActive = false;
        const usage = mapAcpPromptUsage(response as RecordValue);
        if (usage) state.events.push({ type: "usage.reported", usage });
        const stop = String(response.stopReason);
        if (stop === "cancelled") state.events.push({ type: "turn.completed", outcome: "interrupted" });
        else if (stop === "refusal") state.events.push({ type: "turn.failed", kind: "refusal", message: "Agent refused the prompt" });
        else {
          if (state.text) state.events.push({ type: "message.completed", text: state.text });
          state.events.push({ type: "turn.completed", outcome: "done" });
        }
      }).catch((error) => {
        state.turnActive = false;
        if (!state.closing) state.events.push({ type: "turn.failed", kind: "engine_error", message: errorMessage(error) });
      });
    return { accepted: true, delivery: "native" };
  }

  async steer(): Promise<TurnReceipt> {
    return { accepted: false, delivery: "queued", reason: "STEER_UNSUPPORTED" };
  }

  async interrupt(handle: SessionHandle): Promise<void> {
    const state = this.require(handle);
    if (!state.connection || !state.sessionId) throw new Error("ACP session not connected");
    state.connection.agent.notify(methods.agent.session.cancel, { sessionId: state.sessionId });
  }

  async respond(handle: SessionHandle, requestId: string, decision: unknown): Promise<void> {
    const resolve = this.require(handle).approvals.get(requestId);
    if (!resolve) return;
    this.require(handle).approvals.delete(requestId);
    resolve(decision);
  }

  async suspend(handle: SessionHandle): Promise<void> {
    const state = this.require(handle);
    state.closing = true;
    state.turnActive = false;
    state.spec.engineSessionRef = state.sessionId ?? state.spec.engineSessionRef;
    for (const resolveApproval of state.approvals.values()) resolveApproval({ approved: false, reason: "ACP session suspended" });
    state.approvals.clear();
    state.connection?.close();
    if (state.child) await processSupervisor.terminate(state.child, "acp_lifecycle");
    state.events.close();
    state.connection = undefined;
    state.child = undefined;
  }

  async resume(ref: string, spec: SessionSpec): Promise<SessionHandle> {
    return this.open({ ...spec, engineSessionRef: ref });
  }

  async close(handle: SessionHandle): Promise<void> {
    const state = this.states.get(handle.sessionId);
    if (!state) return;
    state.closing = true;
    state.turnActive = false;
    for (const resolveApproval of state.approvals.values()) resolveApproval({ approved: false, reason: "ACP session closed" });
    state.approvals.clear();
    state.connection?.close();
    if (state.child) await processSupervisor.terminate(state.child, "acp_lifecycle");
    state.events.close();
    this.states.delete(handle.sessionId);
  }

  async *events(handle: SessionHandle): AsyncIterable<EngineEvent> {
    yield* this.require(handle).events;
  }

  private async ensureConnection(state: AcpState): Promise<void> {
    if (state.connection) return;
    if (!state.spec.command) throw new Error("ACP role requires command");
    const child = processSupervisor.spawn(state.spec.command, state.spec.args ?? [], state.spec.cwd, state.spec.env ?? {});
    if (!child.stdin || !child.stdout) throw new Error("ACP process has no stdio");
    state.child = child;
    if (child.pid) state.spec.onProcess?.(child.pid);
    child.once("exit", (code, signal) => {
      if (state.child !== child) return;
      state.child = undefined;
      state.connection = undefined;
      state.spec.engineSessionRef = state.sessionId ?? state.spec.engineSessionRef;
      for (const resolveApproval of state.approvals.values()) resolveApproval({ approved: false, reason: "ACP process exited" });
      state.approvals.clear();
      if (!state.closing && state.turnActive) {
        state.turnActive = false;
        state.events.push({ type: "turn.failed", kind: "process_exit", message: `ACP exited unexpectedly (code=${code}, signal=${signal})` });
      }
    });
    const app = client({ name: "tomia" })
      .onRequest(methods.client.elicitation.create, async (context) => handleAcpElicitation(state, context.params))
      .onRequest(methods.client.session.requestPermission, async (context) => this.onPermission(state, context.params))
      .onNotification(methods.client.session.update, (context) => this.onUpdate(state, context.params));
    const stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
    const connection = app.connect(stream);
    state.connection = connection;
    try {
      await withTimeout(this.connectTimeoutMs, "ACP agent handshake", () => this.handshake(connection, state));
    } catch (error) {
      state.closing = true;
      connection.close();
      await processSupervisor.terminate(child, "acp_lifecycle").catch(() => undefined);
      state.connection = undefined;
      state.child = undefined;
      state.sessionId = undefined;
      state.closing = false;
      throw error;
    }
  }

  private async handshake(connection: ClientConnection, state: AcpState): Promise<void> {
    await connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: ACP_CLIENT_CAPABILITIES, clientInfo: { name: "tomia", version: TOMIA_VERSION } });
    const mcpServers = buildAcpMcpServers(state.spec);
    if (state.spec.engineSessionRef) {
      state.sessionId = state.spec.engineSessionRef;
      try {
        await connection.agent.request(methods.agent.session.load, { sessionId: state.sessionId, cwd: state.spec.cwd, mcpServers, systemPrompt: { type: "append", text: state.spec.systemPrompt } });
      } catch (error) {
        state.events.push({ type: "diagnostic", level: "warn", message: `ACP load failed, new session used: ${errorMessage(error)}` });
        const created = await connection.agent.request(methods.agent.session.new, { cwd: state.spec.cwd, mcpServers, systemPrompt: { type: "append", text: state.spec.systemPrompt } }) as { sessionId: string };
        state.sessionId = created.sessionId;
      }
    } else {
      const created = await connection.agent.request(methods.agent.session.new, { cwd: state.spec.cwd, mcpServers, systemPrompt: { type: "append", text: state.spec.systemPrompt } }) as { sessionId: string };
      state.sessionId = created.sessionId;
    }
    state.events.push({ type: "session.opened", ref: state.sessionId ?? failSession() });
  }

  private async onPermission(state: AcpState, params: { sessionId: string; toolCall: { toolCallId: string; title?: string | null; rawInput?: unknown }; options: Array<{ optionId: string; kind: string }> }): Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }> {
    if (params.sessionId !== state.sessionId) throw new Error("Permission for another session");
    const requestId = params.toolCall.toolCallId;
    const decision = await this.ask(state, requestId, { ...params.toolCall });
    return selectAcpPermissionOutcome(params.options, decision);
  }

  private onUpdate(state: AcpState, params: { sessionId: string; update: RecordValue }): void {
    if (params.sessionId !== state.sessionId) return;
    applyAcpSessionUpdate(state, params.update);
  }

  private async ask(state: AcpState, requestId: string, detail: unknown): Promise<unknown> {
    state.events.push({ type: "approval.requested", requestId, kind: "permission", detail });
    return new Promise((resolve) => state.approvals.set(requestId, resolve));
  }

  private require(handle: SessionHandle): AcpState {
    const state = this.states.get(handle.sessionId);
    if (!state) throw new Error(`ACP session not found: ${handle.sessionId}`);
    return state;
  }
}
