import { connect, type Socket } from "node:net";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class TomiaClient {
  private socket?: Socket;
  private buffer = "";
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private eventHandler?: (event: unknown) => void;

  constructor(private readonly path: string) {}

  async connect(): Promise<void> {
    if (this.socket) return;
    const socket = connect(this.path);
    this.socket = socket;
    socket.setEncoding("utf8");
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    socket.on("data", (chunk: string) => this.receive(chunk));
    socket.on("close", () => this.failAll(new Error("Tomia daemon disconnected")));
    socket.on("error", (error) => this.failAll(error));
  }

  request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.socket) throw new Error("RPC client not connected");
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.socket?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  onEvent(handler: (event: unknown) => void): void {
    this.eventHandler = handler;
  }

  close(): void {
    this.socket?.end();
    this.socket = undefined;
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf("\n");
      if (!line.trim()) continue;
      const message = JSON.parse(line) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: unknown };
      if (message.method === "event") this.eventHandler?.(message.params);
      else if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      }
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.socket = undefined;
  }
}
