import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { processSupervisor } from "../process-supervisor.js";
import { errorMessage } from "../log.js";
import type { EngineAdapter, EngineEvent, FusionDelegationInput, ImageGenerationToolHandlers, SessionHandle, SessionSpec, TurnInput, TurnReceipt } from "../types.js";
import { RpcProcess } from "./rpc.js";
import { AsyncQueue } from "./util.js";

interface PiWorkerState {
  spec: SessionSpec;
  child: ChildProcess;
  rpc: RpcProcess;
  events: AsyncQueue<EngineEvent>;
  closing: boolean;
}

export function resolvePiWorkerLaunch(): { command: string; args: string[]; envPatch?: Record<string, string> } {
  const here = dirname(fileURLToPath(import.meta.url));
  const sourceWorker = resolve(here, "pi-worker.ts");
  const compiledWorker = resolve(here, "pi-worker.js");
  const entry = existsSync(sourceWorker) ? sourceWorker : compiledWorker;
  const args = entry === sourceWorker ? ["--import", "tsx", entry] : [entry];
  const envPatch = process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : undefined;
  return { command: process.execPath, args, ...(envPatch ? { envPatch } : {}) };
}

function serializeSessionSpec(spec: SessionSpec): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...spec };
  delete copy.onSidekickRun;
  delete copy.imageTools;
  delete copy.onProcess;
  return copy;
}

export class PiProcessAdapter implements EngineAdapter {
  readonly engine = "pi" as const;
  private readonly states = new Map<string, PiWorkerState>();
  private readonly readArtifact: (uri: string, options: { offset?: number; limit?: number; grep?: string }) => string;

  constructor(readArtifact?: (uri: string, options: { offset?: number; limit?: number; grep?: string }) => string) {
    this.readArtifact = readArtifact ?? (() => { throw new Error("Artifact reader unavailable"); });
  }

  async capabilities(): Promise<Record<string, unknown>> {
    return {
      resume: true, interrupt: true, steer: "native", permissionCallback: true,
      compactionEvent: true, structuredOutput: false, nativeSandbox: false,
      outOfProcess: true, imageInput: true, usageReporting: "cost", tested_version: "1.6.0",
    };
  }

  async open(spec: SessionSpec): Promise<SessionHandle> {
    if (spec.sandbox === "L2" || spec.sandbox === "L3") {
      throw new Error(`Pi OS-level sandbox ${spec.sandbox} is not enforceable`);
    }
    const state = this.spawnWorker(spec);
    try {
      const handle = await state.rpc.request("open", {
        spec: serializeSessionSpec(spec),
        hasSidekickRun: Boolean(spec.onSidekickRun),
        hasImageTools: Boolean(spec.imageTools),
        ...(spec.mcpToolTimeoutSec ? { sidekickTimeoutMs: spec.mcpToolTimeoutSec * 1000 } : {}),
      }) as SessionHandle;
      return handle;
    } catch (error) {
      await this.destroyState(spec.sessionId, state, "pi_open_failed");
      throw error;
    }
  }

  async resume(ref: string, spec: SessionSpec): Promise<SessionHandle> {
    if (spec.sandbox === "L2" || spec.sandbox === "L3") {
      throw new Error(`Pi OS-level sandbox ${spec.sandbox} is not enforceable`);
    }
    const state = this.spawnWorker({ ...spec, engineSessionRef: ref });
    try {
      const handle = await state.rpc.request("resume", {
        ref,
        spec: serializeSessionSpec({ ...spec, engineSessionRef: ref }),
        hasSidekickRun: Boolean(spec.onSidekickRun),
        hasImageTools: Boolean(spec.imageTools),
        ...(spec.mcpToolTimeoutSec ? { sidekickTimeoutMs: spec.mcpToolTimeoutSec * 1000 } : {}),
      }) as SessionHandle;
      return handle;
    } catch (error) {
      await this.destroyState(spec.sessionId, state, "pi_resume_failed");
      throw error;
    }
  }

  async sendTurn(handle: SessionHandle, input: TurnInput): Promise<TurnReceipt> {
    const state = this.require(handle);
    return await state.rpc.request("sendTurn", { input }, 120_000) as TurnReceipt;
  }

  async steer(handle: SessionHandle, text: string): Promise<TurnReceipt> {
    const state = this.require(handle);
    return await state.rpc.request("steer", { text }, 30_000) as TurnReceipt;
  }

  async interrupt(handle: SessionHandle): Promise<void> {
    const state = this.require(handle);
    await state.rpc.request("interrupt", {}, 30_000);
  }

  async respond(handle: SessionHandle, requestId: string, decision: unknown): Promise<void> {
    const state = this.require(handle);
    await state.rpc.request("respond", { requestId, decision }, 30_000);
  }

  async updateConfig(handle: SessionHandle, patch: { model?: string; effort?: string; access?: "write" | "read_only" }): Promise<boolean> {
    const state = this.require(handle);
    return await state.rpc.request("updateConfig", { patch }, 30_000) as boolean;
  }

  async compact(handle: SessionHandle, options?: { focus?: string }): Promise<{ summary?: string; native: true }> {
    const state = this.require(handle);
    return await state.rpc.request("compact", { options }, 180_000) as { summary?: string; native: true };
  }

  async suspend(handle: SessionHandle): Promise<void> {
    const state = this.states.get(handle.sessionId);
    if (!state) return;
    state.closing = true;
    await state.rpc.request("suspend", {}, 5_000).catch(() => undefined);
    await this.destroyState(handle.sessionId, state, "pi_suspend");
  }

  async close(handle: SessionHandle): Promise<void> {
    const state = this.states.get(handle.sessionId);
    if (!state) return;
    state.closing = true;
    await state.rpc.request("close", {}, 5_000).catch(() => undefined);
    await this.destroyState(handle.sessionId, state, "pi_close");
  }

  async *events(handle: SessionHandle): AsyncIterable<EngineEvent> {
    yield* this.require(handle).events;
  }

  private spawnWorker(spec: SessionSpec): PiWorkerState {
    const launch = resolvePiWorkerLaunch();
    const env = { ...spec.env, ...(launch.envPatch ?? {}) };
    const child = processSupervisor.spawn(launch.command, launch.args, spec.cwd, env);
    if (child.pid) spec.onProcess?.(child.pid);
    const events = new AsyncQueue<EngineEvent>();
    const state: PiWorkerState = { spec, child, rpc: undefined as unknown as RpcProcess, events, closing: false };
    state.rpc = new RpcProcess(
      child,
      (method, params) => this.handleWorkerRequest(state, method, params),
      (method, params) => {
        if (method === "event" && params && typeof params === "object") {
          events.push(params as EngineEvent);
        }
      },
      (error) => {
        if (!state.closing) {
          events.push({ type: "turn.failed", kind: "process_exit", message: errorMessage(error) });
        }
        events.close();
      },
    );
    this.states.set(spec.sessionId, state);
    return state;
  }

  private async handleWorkerRequest(state: PiWorkerState, method: string, params: unknown): Promise<unknown> {
    const payload = (params ?? {}) as Record<string, unknown>;
    if (method === "readArtifact") {
      return this.readArtifact(String(payload.uri ?? ""), (payload.options ?? {}) as { offset?: number; limit?: number; grep?: string });
    }
    if (method === "onSidekickRun") {
      if (!state.spec.onSidekickRun) throw new Error("Sidekick callback unavailable");
      return state.spec.onSidekickRun(payload.input as FusionDelegationInput);
    }
    if (method === "image.listModels") {
      if (!state.spec.imageTools) throw new Error("Image tools unavailable");
      return state.spec.imageTools.listModels();
    }
    if (method === "image.generate") {
      if (!state.spec.imageTools) throw new Error("Image tools unavailable");
      return state.spec.imageTools.generate(payload.input as Parameters<ImageGenerationToolHandlers["generate"]>[0]);
    }
    throw new Error(`Unsupported Pi worker callback: ${method}`);
  }

  private async destroyState(sessionId: string, state: PiWorkerState, reason: string): Promise<void> {
    state.closing = true;
    await state.rpc.terminate(reason).catch(() => undefined);
    state.rpc.close();
    state.events.close();
    if (this.states.get(sessionId) === state) this.states.delete(sessionId);
  }

  private require(handle: SessionHandle): PiWorkerState {
    const state = this.states.get(handle.sessionId);
    if (!state) throw new Error(`Pi session not found: ${handle.sessionId}`);
    return state;
  }
}
