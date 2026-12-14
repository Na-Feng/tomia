import { createRequire } from "node:module";
import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, resolve } from "node:path";
import { processSupervisor } from "../process-supervisor.js";

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class RpcProcess {
  private sequence = 0;
  private readonly pending = new Map<number, { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly lines: ReturnType<typeof createInterface>;

  constructor(
    private readonly child: ChildProcess,
    private readonly onRequest: (method: string, params: unknown) => Promise<unknown>,
    private readonly onNotification: (method: string, params: unknown) => void,
    private readonly onFailure: (error: Error) => void,
  ) {
    if (!child.stdout || !child.stdin) throw new Error("RPC child needs stdin and stdout");
    this.lines = createInterface({ input: child.stdout });
    this.lines.on("line", (line) => { void this.receive(line); });
    child.on("error", (error) => this.failAll(error));
    child.on("exit", (code, signal) => {
      if (code !== 0 || signal) this.failAll(new Error(`RPC process exited: code=${code}, signal=${signal}`));
    });
  }

  request(method: string, params: unknown = {}): Promise<unknown> {
    const id = ++this.sequence;
    const message: RpcMessage = { id, method, params };
    return new Promise((resolveResult, reject) => {
      this.pending.set(id, { method, resolve: resolveResult, reject });
      this.child.stdin?.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) {
          this.pending.delete(id);
          reject(error);
        }
      });
    });
  }

  notify(method: string, params: unknown = {}): void {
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
        this.child.stdin?.write(`${JSON.stringify({ id: message.id, result })}\n`);
      } catch (error) {
        this.child.stdin?.write(`${JSON.stringify({ id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })}\n`);
      }
      return;
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      this.pending.delete(Number(message.id));
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}${message.error.data ? `: ${JSON.stringify(message.error.data)}` : ""}`));
      else pending.resolve(message.result);
      return;
    }
    if (message.method) this.onNotification(message.method, message.params);
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.onFailure(error);
  }
}

export function resolveCodexBinary(platform: NodeJS.Platform = process.platform, arch: NodeJS.Architecture = process.arch): string {
  const require = createRequire(import.meta.url);
  const key = `${platform}-${arch}`;
  const entries: Record<string, { packageName: string; vendor: string; binary: string }> = {
    "darwin-arm64": { packageName: "@openai/codex-darwin-arm64", vendor: "aarch64-apple-darwin", binary: "codex" },
    "darwin-x64": { packageName: "@openai/codex-darwin-x64", vendor: "x86_64-apple-darwin", binary: "codex" },
    "linux-x64": { packageName: "@openai/codex-linux-x64", vendor: "x86_64-unknown-linux-musl", binary: "codex" },
    "linux-arm64": { packageName: "@openai/codex-linux-arm64", vendor: "aarch64-unknown-linux-musl", binary: "codex" },
    "win32-x64": { packageName: "@openai/codex-win32-x64", vendor: "x86_64-pc-windows-msvc", binary: "codex.exe" },
    "win32-arm64": { packageName: "@openai/codex-win32-arm64", vendor: "aarch64-pc-windows-msvc", binary: "codex.exe" },
  };
  const entry = entries[key];
  if (!entry) throw new Error(`No bundled Codex binary for ${key}`);
  const packagePath = require.resolve(`${entry.packageName}/package.json`);
  return resolve(dirname(packagePath), "vendor", entry.vendor, "bin", entry.binary);
}
