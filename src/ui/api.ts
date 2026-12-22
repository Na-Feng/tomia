import type { ContextAttachment, EventRecord, ImageAttachment } from "../types.js";
import type { TurnPhasePayload } from "../turn-status.js";

export class UnauthorizedError extends Error {
  constructor() {
    super("Unauthorized");
  }
}

export class RpcError extends Error {
  constructor(message: string, readonly code = -32000, readonly data?: unknown) {
    super(message);
    this.name = "RpcError";
  }
}

export function scrubTokenFromUrl(): void {
  const url = new URL(window.location.href);
  if (url.searchParams.has("token")) {
    url.searchParams.delete("token");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }
}

export async function loginWithToken(token: string): Promise<void> {
  const res = await fetch("/api/auth", {
    method: "POST",
    headers: { "content-type": "application/json", "x-tomia-client": "web" },
    body: JSON.stringify({ token: token.trim() }),
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error(`Auth failed (${res.status})`);
}

export async function rpc<T>(method: string, params: Record<string, unknown> = {}, id?: string): Promise<T> {
  const res = await fetch("/api/rpc", {
    method: "POST",
    headers: { "content-type": "application/json", "x-tomia-client": "web" },
    body: JSON.stringify({ jsonrpc: "2.0", id: id ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`, method, params }),
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const payload = await res.json() as { result?: T; error?: { code?: number; message?: string; data?: unknown } };
  if (payload.error) throw new RpcError(payload.error.message ?? `RPC error: ${method}`, payload.error.code ?? -32000, payload.error.data);
  return payload.result as T;
}

export async function uploadImage(file: File | Blob, name?: string): Promise<ImageAttachment> {
  const filename = name ?? (file instanceof File ? file.name : "paste.png");
  const res = await fetch(`/api/upload?name=${encodeURIComponent(filename)}`, {
    method: "POST",
    headers: { "content-type": file.type || "application/octet-stream", "x-tomia-client": "web" },
    body: file,
  });
  if (res.status === 401) throw new UnauthorizedError();
  const payload = await res.json() as ImageAttachment & { error?: string };
  if (!res.ok) throw new Error(payload.error ?? `Upload failed (${res.status})`);
  return payload;
}

export async function uploadFileAttachment(file: File): Promise<ContextAttachment> {
  const res = await fetch("/api/upload/file", {
    method: "POST",
    headers: { "content-type": file.type || "application/octet-stream", "x-tomia-client": "web", "x-filename": encodeURIComponent(file.name) },
    body: file,
  });
  if (res.status === 401) throw new UnauthorizedError();
  const payload = await res.json() as ContextAttachment & { error?: string };
  if (!res.ok) throw new Error(payload.error ?? `Upload failed (${res.status})`);
  return payload;
}

export function workspaceImageUrl(path: string, threadId?: string | null): string {
  return `/api/workspace/image?path=${encodeURIComponent(path)}${threadId ? `&thread_id=${encodeURIComponent(threadId)}` : ""}`;
}

export async function createSandboxPreview(code: string, kind: "html" | "svg"): Promise<{ id: string; url: string }> {
  const res = await fetch("/api/preview", {
    method: "POST",
    headers: { "content-type": "application/json", "x-tomia-client": "web" },
    body: JSON.stringify({ code, kind }),
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error(`Preview failed (${res.status})`);
  return await res.json() as { id: string; url: string };
}

export function artifactRawUrl(uri: string): string {
  return `/api/artifact/raw?uri=${encodeURIComponent(uri)}`;
}

export interface LiveStreamSnapshotPayload {
  delta?: string;
  thinking?: string;
  thinking_started_at?: number;
  tool_outputs?: Record<string, string>;
}

export interface StreamHandlers {
  onState: (event: EventRecord) => void;
  onDelta: (payload: { thread_id: string; delta: string }) => void;
  onThinking: (payload: { thread_id: string; delta: string; started_at: number }) => void;
  onToolOutput: (payload: { thread_id: string; item_key: string; delta: string }) => void;
  onPhase: (payload: TurnPhasePayload) => void;
  onSuggestion: (payload: { thread_id: string; suggestion: string | null }) => void;
  onWorkspace: (payload: { thread_id: string }) => void;
  onLiveSnapshot?: (snapshots: Record<string, LiveStreamSnapshotPayload>) => void;
  onResync: () => void;
  onStatus: (status: "live" | "reconnecting") => void;
}

export class EventStream {
  private source?: EventSource;
  private timer?: number;
  private closed = false;
  private attempt = 0;

  constructor(private getSinceSeq: () => number, private readonly handlers: StreamHandlers) {}

  start(): void {
    this.closed = false;
    this.connect();
  }

  stop(): void {
    this.closed = true;
    if (this.timer) window.clearTimeout(this.timer);
    this.source?.close();
    this.source = undefined;
  }

  private connect(): void {
    if (this.closed) return;
    this.source?.close();
    const seq = this.getSinceSeq();
    const es = new EventSource(`/api/events?since_seq=${encodeURIComponent(String(seq))}`);
    this.source = es;

    es.addEventListener("ready", () => {
      this.attempt = 0;
      this.handlers.onStatus("live");
    });
    es.addEventListener("state", (ev) => {
      const event = JSON.parse((ev as MessageEvent).data) as EventRecord;
      this.handlers.onState(event);
    });
    es.addEventListener("delta", (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as { thread_id: string; delta: string };
      this.handlers.onDelta(payload);
    });
    es.addEventListener("thinking", (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as { thread_id: string; delta: string; started_at: number };
      this.handlers.onThinking(payload);
    });
    es.addEventListener("tool_output", (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as { thread_id: string; item_key: string; delta: string };
      this.handlers.onToolOutput(payload);
    });
    es.addEventListener("phase", (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as TurnPhasePayload;
      this.handlers.onPhase(payload);
    });
    es.addEventListener("suggestion", (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as { thread_id: string; suggestion: string | null };
      this.handlers.onSuggestion(payload);
    });
    es.addEventListener("workspace", (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as { thread_id: string };
      this.handlers.onWorkspace(payload);
    });
    es.addEventListener("live_snapshot", (ev) => {
      const payload = JSON.parse((ev as MessageEvent).data) as Record<string, LiveStreamSnapshotPayload>;
      this.handlers.onLiveSnapshot?.(payload);
    });
    es.addEventListener("resync", () => {
      this.handlers.onResync();
    });
    es.onerror = () => {
      es.close();
      if (this.closed) return;
      this.handlers.onStatus("reconnecting");
      const delay = Math.min(8000, 400 * 2 ** Math.min(this.attempt++, 4));
      this.timer = window.setTimeout(() => this.connect(), delay);
    };
  }
}
