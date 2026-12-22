import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { processSupervisor } from "../process-supervisor.js";

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const DEFAULT_RPC_TIMEOUT_MS = 60_000;

export class RpcProcess {
  private sequence = 0;
  private closed = false;
  private readonly pending = new Map<number, { method: string; timer: NodeJS.Timeout; resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly lines: ReturnType<typeof createInterface>;

  constructor(
    private readonly child: ChildProcess,
    private readonly onRequest: (method: string, params: unknown) => Promise<unknown>,
    private readonly onNotification: (method: string, params: unknown) => void,
    private readonly onFailure: (error: Error) => void,
    private readonly defaultTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ) {
    if (!child.stdout || !child.stdin) throw new Error("RPC child needs stdin and stdout");
    this.lines = createInterface({ input: child.stdout });
    this.lines.on("line", (line) => { void this.receive(line); });
    child.on("error", (error) => this.failAll(error));
    child.on("exit", (code, signal) => {
      this.failAll(new Error(`RPC process exited: code=${code}, signal=${signal}`));
    });
  }

  request(method: string, params: unknown = {}, timeoutMs = this.defaultTimeoutMs): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(`RPC connection closed: ${method}`));
    const id = ++this.sequence;
    const message: RpcMessage = { id, method, params };
    return new Promise((resolveResult, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.reject(new Error(`RPC request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { method, timer, resolve: resolveResult, reject });
      this.child.stdin?.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) {
          const entry = this.pending.get(id);
          if (entry) clearTimeout(entry.timer);
          this.pending.delete(id);
          reject(error);
        }
      });
    });
  }

  notify(method: string, params: unknown = {}): void {
    if (this.closed) return;
    this.child.stdin?.write(`${JSON.stringify({ method, params })}\n`);
  }

  async terminate(reason = "shutdown"): Promise<void> {
    await processSupervisor.terminate(this.child, reason);
  }

  close(): void {
    this.lines.close();
    this.child.stdin?.end();
    this.failAll(new Error("RPC connection closed"));
  }

  private async receive(line: string): Promise<void> {
    let message: RpcMessage;
    try { message = JSON.parse(line) as RpcMessage; } catch (error) { this.onFailure(new Error(`Invalid RPC JSON: ${line.slice(0, 200)}`, { cause: error })); return; }
    if (message.id !== undefined && message.method) {
      try {
        const result = await this.onRequest(message.method, message.params);
        if (!this.closed) this.child.stdin?.write(`${JSON.stringify({ id: message.id, result })}\n`);
      } catch (error) {
        if (!this.closed) this.child.stdin?.write(`${JSON.stringify({ id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })}\n`);
      }
      return;
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(Number(message.id));
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}${message.error.data ? `: ${JSON.stringify(message.error.data)}` : ""}`));
      else pending.resolve(message.result);
      return;
    }
    if (message.method) this.onNotification(message.method, message.params);
  }

  private failAll(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.onFailure(error);
  }
}
