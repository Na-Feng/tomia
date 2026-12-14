import { TomiaClient } from "../src/rpc-client.js";
import { RpcServer } from "../src/rpc-server.js";

export class TomiaRpcTest {
  readonly client = new TomiaClient("");
  private server: RpcServer;
  private socket: string;

  constructor(socket: string) {
    this.socket = socket;
    this.server = new RpcServer(async (method) => method === "ping" ? { ok: true } : { ok: false }, () => undefined);
    Object.assign(this.client, { path: socket });
  }

  async start(): Promise<void> {
    await this.server.listen(this.socket);
    await this.client.connect();
  }

  call(method: string): Promise<unknown> {
    return this.client.request(method);
  }

  broadcast(method: string, params: unknown): void {
    this.server.broadcast(method, params);
  }

  async stop(): Promise<void> {
    this.client.close();
    await this.server.close(this.socket);
  }
}
