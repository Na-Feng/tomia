import { createInterface } from "node:readline";
import { PiAdapter } from "./pi.js";
import type { FusionDelegationInput, ImageGenerationToolHandlers, SessionHandle, SessionSpec, TurnInput } from "../types.js";

// Redirect informational logs to stderr so stdout carries only NDJSON RPC frames.
console.log = (...args: unknown[]) => { console.error(...args); };
console.info = (...args: unknown[]) => { console.error(...args); };
console.debug = (...args: unknown[]) => { console.error(...args); };

interface RpcFrame {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

let seq = 0;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
let activeHandle: SessionHandle | undefined;
let pumpStarted = false;

function writeFrame(frame: RpcFrame): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function callParent(method: string, params: Record<string, unknown> = {}, timeoutMs = 120_000): Promise<unknown> {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Parent RPC timed out after ${timeoutMs}ms: ${method}`));
    }, timeoutMs);
    timer.unref();
    pending.set(id, { resolve, reject, timer });
    writeFrame({ id, method, params });
  });
}

function failPending(reason: string): void {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
  }
  pending.clear();
}

const adapter = new PiAdapter(async (uri, options) => {
  return await callParent("readArtifact", { uri, options }, 30_000) as string;
});

function buildWorkerSpec(rawSpec: SessionSpec, flags: { hasSidekickRun?: boolean; hasImageTools?: boolean; sidekickTimeoutMs?: number }): SessionSpec {
  const spec: SessionSpec = { ...rawSpec };
  if (flags.hasSidekickRun) {
    const timeoutMs = flags.sidekickTimeoutMs ?? 15 * 60 * 1000;
    spec.onSidekickRun = async (input: FusionDelegationInput) => {
      return await callParent("onSidekickRun", { input }, timeoutMs) as Awaited<ReturnType<NonNullable<SessionSpec["onSidekickRun"]>>>;
    };
  }
  if (flags.hasImageTools) {
    const imageTools: ImageGenerationToolHandlers = {
      listModels: async () => await callParent("image.listModels", {}, 60_000) as Awaited<ReturnType<ImageGenerationToolHandlers["listModels"]>>,
      generate: async (input) => await callParent("image.generate", { input }, 180_000) as Awaited<ReturnType<ImageGenerationToolHandlers["generate"]>>,
    };
    spec.imageTools = imageTools;
  }
  return spec;
}

function startEventPump(handle: SessionHandle): void {
  if (pumpStarted) return;
  pumpStarted = true;
  void (async () => {
    try {
      for await (const event of adapter.events(handle)) {
        writeFrame({ method: "event", params: event as unknown as Record<string, unknown> });
      }
    } catch (error) {
      writeFrame({
        method: "event",
        params: { type: "turn.failed", kind: "engine_error", message: error instanceof Error ? error.message : String(error) },
      });
    }
  })();
}

async function handleRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
  if (method === "open") {
    const spec = buildWorkerSpec(params.spec as SessionSpec, params as { hasSidekickRun?: boolean; hasImageTools?: boolean; sidekickTimeoutMs?: number });
    activeHandle = await adapter.open(spec);
    startEventPump(activeHandle);
    return activeHandle;
  }
  if (method === "resume") {
    const ref = String(params.ref ?? "");
    const spec = buildWorkerSpec(params.spec as SessionSpec, params as { hasSidekickRun?: boolean; hasImageTools?: boolean; sidekickTimeoutMs?: number });
    activeHandle = await adapter.resume(ref, spec);
    startEventPump(activeHandle);
    return activeHandle;
  }
  if (!activeHandle) throw new Error(`Pi worker session is not open for method ${method}`);
  if (method === "sendTurn") return adapter.sendTurn(activeHandle, params.input as TurnInput);
  if (method === "steer") return adapter.steer(activeHandle, String(params.text ?? ""));
  if (method === "interrupt") {
    await adapter.interrupt(activeHandle);
    return { ok: true };
  }
  if (method === "respond") {
    await adapter.respond(activeHandle, String(params.requestId ?? ""), params.decision);
    return { ok: true };
  }
  if (method === "updateConfig") {
    return adapter.updateConfig(activeHandle, (params.patch ?? {}) as { model?: string; effort?: string; access?: "write" | "read_only" });
  }
  if (method === "compact") {
    return adapter.compact(activeHandle, params.options as { focus?: string } | undefined);
  }
  if (method === "suspend") {
    await adapter.suspend(activeHandle);
    failPending("Pi worker suspended");
    return { ok: true };
  }
  if (method === "close") {
    await adapter.close(activeHandle);
    failPending("Pi worker closed");
    setImmediate(() => process.exit(0));
    return { ok: true };
  }
  throw new Error(`Unsupported Pi worker method: ${method}`);
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let frame: RpcFrame;
  try {
    frame = JSON.parse(line) as RpcFrame;
  } catch (error) {
    console.error("pi-worker invalid JSON:", error);
    return;
  }
  if (frame.id !== undefined && frame.method) {
    void handleRequest(frame.method, frame.params ?? {})
      .then((result) => writeFrame({ id: frame.id, result }))
      .catch((error) => writeFrame({ id: frame.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }));
    return;
  }
  if (frame.id !== undefined) {
    const entry = pending.get(Number(frame.id));
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(Number(frame.id));
    if (frame.error) entry.reject(new Error(frame.error.message));
    else entry.resolve(frame.result);
  }
});

lines.on("close", () => {
  failPending("Parent stdin closed");
  const handle = activeHandle;
  if (!handle) { process.exit(0); return; }
  void adapter.close(handle).finally(() => process.exit(0));
});
