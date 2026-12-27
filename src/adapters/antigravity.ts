import { mkdirSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { client, methods, ndJsonStream, type ClientConnection } from "@agentclientprotocol/sdk";
import type { EngineAdapter, EngineEvent, SessionHandle, SessionSpec, TurnInput, TurnReceipt } from "../types.js";
import { ProcessGroups } from "../isolation.js";
import { errorMessage } from "../log.js";
import { TOMIA_VERSION } from "../version.js";
import { AsyncQueue, withTimeout } from "./util.js";
import { ACP_CLIENT_CAPABILITIES, ACP_CONNECT_TIMEOUT_MS, applyAcpSessionUpdate, handleAcpElicitation, buildAcpMcpServers, buildAcpPrompt, mapAcpPromptUsage, resolveAgyBinary, selectAcpPermissionOutcome, type RecordValue } from "./acp-shared.js";

export function buildAntigravityArgs(spec: SessionSpec): string[] {
  const args = ["acp", "--disable-telemetry"];
  if (spec.logDir) {
    mkdirSync(spec.logDir, { recursive: true, mode: 0o700 });
    args.push("--cli_log_file", resolve(spec.logDir, `agy-${spec.sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.log`));
  }
  if (spec.sandbox === "L2" || spec.sandbox === "L3") args.push("--sandbox");
  const extra = spec.args ?? [];
  for (let index = 0; index < extra.length; index += 1) {
    const arg = extra[index] ?? "";
    const match = arg.match(/^--app[-_]data[-_]dir(?:=(.*))?$/);
    if (match) {
      const value = match[1] ?? extra[index + 1];
      if (value && isAbsolute(value)) throw new Error("Antigravity --app-data-dir must not be absolute");
    }
  }
  return [...args, ...extra];
}

interface AgyState {
  spec: SessionSpec;
  child?: ChildProcess;
  connection?: ClientConnection;
  sessionId?: string;
  modes?: RecordValue;
  events: AsyncQueue<EngineEvent>;
  text: string;
  costSeen: number;
  toolNames: Map<string, string>;
  approvals: Map<string, (decision: unknown) => void>;
  closing: boolean;
  stderrTail: string;
  turnActive: boolean;
}

export class AntigravityAdapter implements EngineAdapter {
  readonly engine = "antigravity" as const;
  private readonly states = new Map<string, AgyState>();
  private readonly processes = new ProcessGroups();

  constructor(private readonly connectTimeoutMs = ACP_CONNECT_TIMEOUT_MS) {}

  async capabilities(): Promise<Record<string, unknown>> {
    return { resume: true, interrupt: true, steer: "none", permissionCallback: true, compactionEvent: true, structuredOutput: false, nativeSandbox: true, imageInput: true, usageReporting: "tokens", tested_version: "1.5.18" };
  }

  async open(spec: SessionSpec): Promise<SessionHandle> {
    this.states.set(spec.sessionId, { spec, events: new AsyncQueue<EngineEvent>(), text: "", costSeen: 0, toolNames: new Map(), approvals: new Map(), closing: false, stderrTail: "", turnActive: false });
    return { sessionId: spec.sessionId, ...(spec.engineSessionRef ? { engineSessionRef: spec.engineSessionRef } : {}) };
  }

  async sendTurn(handle: SessionHandle, input: TurnInput): Promise<TurnReceipt> {
    const state = this.require(handle);
    await this.ensureConnection(state);
    if (!state.connection || !state.sessionId) throw new Error("Antigravity session did not start");
    state.text = "";
    state.toolNames.clear();
    state.turnActive = true;
    state.events.push({ type: "turn.started", turnId: input.messageId });
    void state.connection.agent.request(methods.agent.session.prompt, { sessionId: state.sessionId, prompt: buildAcpPrompt(input, Boolean(input.outputSchema)) })
      .then((response) => {
        state.turnActive = false;
        const usage = mapAcpPromptUsage(response as RecordValue);
        if (usage) state.events.push({ type: "usage.reported", usage });
        const stop = String(response.stopReason);
        if (stop === "refusal") state.events.push({ type: "turn.failed", kind: "refusal", message: "Agent refused the prompt" });
        else {
          if (state.text) state.events.push({ type: "message.completed", text: state.text });
          state.events.push({ type: "turn.completed", outcome: stop === "cancelled" ? "interrupted" : "done" });
        }
      }).catch((error) => {
        state.turnActive = false;
        if (state.closing) return;
        const tail = state.stderrTail.trim();
        state.events.push({ type: "turn.failed", kind: "engine_error", message: tail && !errorMessage(error).includes(tail.slice(0, 80)) ? `${errorMessage(error)} | stderr: ${tail}` : errorMessage(error) });
      });
    return { accepted: true, delivery: "native" };
  }

  async steer(): Promise<TurnReceipt> {
    return { accepted: false, delivery: "queued", reason: "STEER_UNSUPPORTED" };
  }

  async interrupt(handle: SessionHandle): Promise<void> {
    const state = this.require(handle);
    if (!state.connection || !state.sessionId) throw new Error("Antigravity session not connected");
    state.connection.agent.notify(methods.agent.session.cancel, { sessionId: state.sessionId });
  }

  async respond(handle: SessionHandle, requestId: string, decision: unknown): Promise<void> {
    const state = this.require(handle);
    const resolveDecision = state.approvals.get(requestId);
    if (!resolveDecision) return;
    state.approvals.delete(requestId);
    resolveDecision(decision);
  }

  async suspend(handle: SessionHandle): Promise<void> {
    const state = this.require(handle);
    state.closing = true;
    state.turnActive = false;
    state.spec.engineSessionRef = state.sessionId ?? state.spec.engineSessionRef;
    for (const resolveApproval of state.approvals.values()) resolveApproval({ approved: false, reason: "Antigravity session suspended" });
    state.approvals.clear();
    await this.closeRemote(state);
    state.connection?.close();
    await this.processes.terminate(handle.sessionId);
    state.events.close();
    state.connection = undefined;
    state.child = undefined;
  }

  async resume(ref: string, spec: SessionSpec): Promise<SessionHandle> {
    return this.open({ ...spec, engineSessionRef: ref });
  }

  async updateConfig(handle: SessionHandle, patch: { model?: string; effort?: string; access?: "write" | "read_only" }): Promise<boolean> {
    const state = this.require(handle);
    if (patch.model !== undefined || patch.effort !== undefined) return false;
    if (patch.access !== undefined && patch.access !== state.spec.access) {
      if (state.connection && state.sessionId) {
        const modeId = resolveAntigravityMode(state.modes, patch.access);
        if (!modeId) return false;
        await state.connection.agent.request(methods.agent.session.setMode, { sessionId: state.sessionId, modeId });
      }
      state.spec.access = patch.access;
    }
    return true;
  }

  async close(handle: SessionHandle): Promise<void> {
    const state = this.states.get(handle.sessionId);
    if (!state) return;
    state.closing = true;
    state.turnActive = false;
    for (const resolveApproval of state.approvals.values()) resolveApproval({ approved: false, reason: "Antigravity session closed" });
    state.approvals.clear();
    await this.closeRemote(state);
    state.connection?.close();
    await this.processes.terminate(handle.sessionId);
    state.events.close();
    this.states.delete(handle.sessionId);
  }

  async *events(handle: SessionHandle): AsyncIterable<EngineEvent> {
    yield* this.require(handle).events;
  }

  private async closeRemote(state: AgyState): Promise<void> {
    if (!state.connection || !state.sessionId) return;
    try {
      await Promise.race([
        state.connection.agent.request(methods.agent.session.close, { sessionId: state.sessionId }),
        new Promise((resolveTimeout) => setTimeout(resolveTimeout, 500)),
      ]);
    } catch { /* best effort */ }
  }

  private async ensureConnection(state: AgyState): Promise<void> {
    if (state.connection) return;
    const binary = state.spec.command?.trim() || resolveAgyBinary(undefined, state.spec.env.HOME);
    const args = buildAntigravityArgs(state.spec);
    const child = this.processes.spawn(state.spec.sessionId, binary, args, { cwd: state.spec.cwd, env: state.spec.env, sandbox: "L1" });
    if (!child.stdin || !child.stdout) throw new Error("Antigravity process has no stdio");
    state.child = child;
    if (child.pid) state.spec.onProcess?.(child.pid);
    child.stderr?.on("data", (chunk: Buffer) => {
      state.stderrTail = (state.stderrTail + chunk.toString("utf8")).slice(-2048);
    });
    child.once("exit", (code) => {
      if (state.child !== child) return;
      state.connection = undefined;
      state.child = undefined;
      state.spec.engineSessionRef = state.sessionId ?? state.spec.engineSessionRef;
      for (const resolveApproval of state.approvals.values()) resolveApproval({ approved: false, reason: "Antigravity process exited" });
      state.approvals.clear();
      if (state.closing) return;
      if (state.turnActive) {
        state.turnActive = false;
        const tail = state.stderrTail.trim();
        state.events.push({ type: "turn.failed", kind: "process_exit", message: `Antigravity exited unexpectedly (code ${code})${tail ? `: ${tail.slice(-300)}` : ""}` });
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
      await withTimeout(this.connectTimeoutMs, "Antigravity handshake", () => this.handshake(connection, state));
    } catch (error) {
      state.closing = true;
      connection.close();
      await this.processes.terminate(state.spec.sessionId).catch(() => undefined);
      state.connection = undefined;
      state.child = undefined;
      state.sessionId = undefined;
      state.closing = false;
      throw error;
    }
  }

  private async handshake(connection: ClientConnection, state: AgyState): Promise<void> {
    await connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: ACP_CLIENT_CAPABILITIES, clientInfo: { name: "tomia", version: TOMIA_VERSION } });
    const mcpServers = buildAcpMcpServers(state.spec);
    const systemPrompt = state.spec.systemPrompt ? { type: "append" as const, text: state.spec.systemPrompt } : undefined;
    const baseParams = { cwd: state.spec.cwd, mcpServers, ...(systemPrompt ? { systemPrompt } : {}) };
    let configOptions: unknown;
    if (state.spec.engineSessionRef) {
      let response: RecordValue | undefined;
      try {
        response = await connection.agent.request(methods.agent.session.resume, { sessionId: state.spec.engineSessionRef, ...baseParams }) as RecordValue;
      } catch {
        try {
          response = await connection.agent.request(methods.agent.session.load, { sessionId: state.spec.engineSessionRef, ...baseParams }) as RecordValue;
        } catch (error) {
          state.events.push({ type: "diagnostic", level: "warn", message: `Antigravity resume/load failed, new session used: ${errorMessage(error)}` });
          response = await connection.agent.request(methods.agent.session.new, baseParams) as RecordValue;
        }
      }
      state.sessionId = typeof response?.sessionId === "string" ? response.sessionId : state.spec.engineSessionRef;
      configOptions = response?.configOptions;
      state.modes = response?.modes as RecordValue | undefined;
    } else {
      const response = await connection.agent.request(methods.agent.session.new, baseParams) as RecordValue;
      state.sessionId = String(response.sessionId);
      configOptions = response.configOptions;
      state.modes = response.modes as RecordValue | undefined;
    }
    if (state.spec.model && state.spec.model !== "default") {
      const updated = await connection.agent.request(methods.agent.session.setConfigOption, { sessionId: state.sessionId, configId: "model", value: state.spec.model }) as RecordValue;
      if (Array.isArray(updated?.configOptions)) configOptions = updated.configOptions;
    }
    if (state.spec.effort) {
      const options = Array.isArray(configOptions) ? configOptions as Array<RecordValue> : [];
      const thought = options.find((item) => item.id === "thought_level") as RecordValue | undefined;
      const values = Array.isArray(thought?.options) ? thought.options as Array<RecordValue> : [];
      const supported = thought && values.length === 0 || values.some((item) => item.value === state.spec.effort);
      if (Array.isArray(configOptions) && (!thought || !supported)) {
        state.events.push({ type: "diagnostic", level: "warn", message: `Antigravity model ${state.spec.model ?? "default"} does not support thought_level=${state.spec.effort}` });
      } else {
        try {
          await connection.agent.request(methods.agent.session.setConfigOption, { sessionId: state.sessionId, configId: "thought_level", value: state.spec.effort });
        } catch (error) {
          state.events.push({ type: "diagnostic", level: "warn", message: errorMessage(error) });
        }
      }
    }
    const modeId = resolveAntigravityMode(state.modes, state.spec.access);
    if (modeId) await connection.agent.request(methods.agent.session.setMode, { sessionId: state.sessionId, modeId });
    else if (state.spec.access === "read_only") throw new Error("Antigravity did not advertise a read-only planning mode");
    state.events.push({ type: "session.opened", ref: state.sessionId });
  }

  private async onPermission(state: AgyState, params: { sessionId: string; toolCall: { toolCallId: string; title?: string | null; rawInput?: unknown }; options: Array<{ optionId: string; kind: string }> }): Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }> {
    if (params.sessionId !== state.sessionId) throw new Error("Permission for another session");
    const requestId = params.toolCall.toolCallId;
    state.events.push({ type: "approval.requested", requestId, kind: "permission", detail: { ...params.toolCall } });
    const decision = await new Promise((resolveDecision) => state.approvals.set(requestId, resolveDecision));
    return selectAcpPermissionOutcome(params.options, decision);
  }

  private onUpdate(state: AgyState, params: { sessionId: string; update: RecordValue }): void {
    if (params.sessionId !== state.sessionId) return;
    if (params.update.sessionUpdate === "current_mode_update" && state.modes) state.modes.currentModeId = params.update.currentModeId;
    applyAcpSessionUpdate(state, params.update);
  }

  private require(handle: SessionHandle): AgyState {
    const state = this.states.get(handle.sessionId);
    if (!state) throw new Error(`Antigravity session not found: ${handle.sessionId}`);
    return state;
  }
}

export function resolveAntigravityMode(modes: RecordValue | undefined, access: "write" | "read_only"): string | undefined {
  const available = Array.isArray(modes?.availableModes) ? modes.availableModes as RecordValue[] : [];
  const planning = (mode: RecordValue) => /^(plan|planning|read[-_ ]?only)$/i.test(String(mode.id)) || /^(plan|planning|read[-_ ]?only)$/i.test(String(mode.name));
  if (access === "read_only") return available.find(planning)?.id as string | undefined;
  const writable = available.filter((mode) => !planning(mode));
  const selected = writable.find((mode) => mode.id === modes?.currentModeId)
    ?? writable.find((mode) => /^(code|default|agent|write|fast)$/i.test(String(mode.id)))
    ?? (writable.length === 1 ? writable[0] : undefined);
  if (!selected && available.length) throw new Error("Antigravity did not advertise an unambiguous coding mode");
  return selected?.id as string | undefined;
}
