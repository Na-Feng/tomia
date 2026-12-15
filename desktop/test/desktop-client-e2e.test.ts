import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { LocalDaemonHost } from "../src/daemon-host.js";
import type { DaemonReadyInfo } from "../src/types.js";

function projectRoot(): string {
  return basename(process.cwd()) === "desktop" ? resolve(process.cwd(), "..") : process.cwd();
}

function tempDir(name: string): string {
  return resolve(projectRoot(), ".tmp", `${name}-${process.pid}-${randomUUID().slice(0, 8)}`);
}

function serverEntryPath(): string {
  const root = projectRoot();
  return resolve(root, "dist", "daemon.js");
}

async function rpc<T>(info: DaemonReadyInfo, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${info.port}/api/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tomia-token": info.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: `${method}-${randomUUID()}`, method, params }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { result?: T; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message ?? `RPC ${method} failed`);
  return body.result as T;
}

test("desktop client drives a real daemon end-to-end over authenticated RPC and survives restart", { timeout: 45_000 }, async () => {
  const dataDir = tempDir("desktop-client-e2e");
  mkdirSync(dataDir, { recursive: true });
  const serverEntry = serverEntryPath();
  assert.equal(existsSync(serverEntry), true, "run npm run build:server before desktop tests");
  const host = new LocalDaemonHost({ serverEntry, dataDir, execPath: process.execPath, readyTimeoutMs: 15_000 });
  try {
    const info = await host.start();
    const bootstrap = await rpc<{ daemon_build_id?: string; threads?: unknown[] }>(info, "bootstrap");
    assert.equal(typeof bootstrap.daemon_build_id, "string");

    const thread = await rpc<{ id: string; engine: string; workspace_mode: string }>(info, "thread.create", { engine: "codex", workspace_mode: "none" });
    assert.ok(thread.id);
    assert.equal(thread.workspace_mode, "none");
    const detail = await rpc<{ thread: { id: string } }>(info, "thread.get", { thread_id: thread.id });
    assert.equal(detail.thread.id, thread.id);

    const restarted = await host.restart();
    assert.equal(host.state(), "connected");
    const afterRestart = await rpc<{ thread: { id: string } }>(restarted, "thread.get", { thread_id: thread.id });
    assert.equal(afterRestart.thread.id, thread.id, "thread persists across desktop-managed daemon restart");
    const unauthorized = await fetch(`http://127.0.0.1:${restarted.port}/api/status`);
    assert.equal(unauthorized.status, 401);
  } finally {
    if (host.state() !== "idle") await host.stop().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
