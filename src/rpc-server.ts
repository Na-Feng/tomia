import { createServer, type Server, type Socket } from "node:net";
import { unlinkSync, existsSync } from "node:fs";
import { isNamedPipe, safeChmod } from "./platform.js";
import { toRpcError } from "./rpc-schema.js";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

export interface RpcHandler {
  (method: string, params: Record<string, unknown>): Promise<unknown>;
}

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_INFLIGHT = 32;

export class RpcServer {
  private server?: Server;
  private readonly clients = new Set<Socket>();

  constructor(private readonly handler: RpcHandler, private readonly log: (event: string, fields?: Record<string, unknown>) => void) {}

  async listen(path: string): Promise<void> {
    if (!isNamedPipe(path) && existsSync(path)) unlinkSync(path);
    this.server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(path, () => resolve());
    });
    if (!isNamedPipe(path)) safeChmod(path, 0o600);
    this.log("rpc.listening", { path });
  }

  broadcast(method: string, params: unknown): void {
    const line = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
    for (const client of this.clients) if (client.writable) client.write(line);
  }

  async close(path: string): Promise<void> {
    for (const client of this.clients) client.destroy();
    const server = this.server;
    if (server?.listening) await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
    if (!isNamedPipe(path) && existsSync(path)) unlinkSync(path);
  }

  private accept(socket: Socket): void {
    this.clients.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let inflight = 0;
    let closed = false;
    const reject = (message: string): void => {
      if (closed) return;
      closed = true;
      inflight = 0;
      this.log("rpc.request.rejected", { reason: message });
      try { socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } })}\n`); } catch { /* connection already gone */ }
      socket.end();
    };
    socket.on("data", (chunk: string) => {
      if (closed) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_BUFFER_BYTES) { reject("Request buffer exceeded limit"); return; }
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line.trim()) continue;
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) { reject("Request line exceeded limit"); return; }
        if (inflight >= MAX_INFLIGHT) { reject("Too many in-flight requests"); return; }
        inflight++;
        void this.handleLine(socket, line).finally(() => { inflight--; });
      }
    });
    socket.on("close", () => { closed = true; this.clients.delete(socket); });
    socket.on("error", (error) => this.log("rpc.client.error", { error: error.message }));
  }

  private async handleLine(socket: Socket, line: string): Promise<void> {
    let request: JsonRpcRequest;
    try { request = JSON.parse(line) as JsonRpcRequest; } catch (error) {
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${String(error)}` } })}\n`);
      return;
    }
    if (request.id === undefined || !request.method) {
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id ?? null, error: { code: -32600, message: "Invalid request" } })}\n`);
      return;
    }
    try {
      const result = await this.handler(request.method, request.params ?? {});
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
    } catch (error) {
      const payload = toRpcError(error);
      this.log("rpc.error", { method: request.method, code: payload.code, error: payload.message });
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: payload })}\n`);
    }
  }
}
