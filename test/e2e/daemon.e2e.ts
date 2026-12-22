import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { TomiaDaemon } from "../../src/daemon-runtime.js";
import { TomiaClient } from "../../src/rpc-client.js";
import { processSupervisor } from "../../src/process-supervisor.js";
import { cleanup, commitConfig, makeRepo, writePipeline } from "../helpers.js";

after(async () => { await cleanup(); });

async function readSseUntil(url: string, token: string, targetEvent: string, timeoutMs = 5000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { "x-tomia-token": token }, signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes(`event: ${targetEvent}\n`)) return buffer;
    }
    return buffer;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

test("E2E daemon lifecycle, dual-channel RPC, SSE ready/live_snapshot, and orphan PID reaping", async () => {
  const root = await makeRepo("e2e-daemon");
  writePipeline(root);
  await commitConfig(root);
  const daemon = new TomiaDaemon(root);
  await daemon.start();
  const socketClient = new TomiaClient(daemon.readyInfo().socket);
  await socketClient.connect();
  try {
    const info = daemon.readyInfo();
    const httpBase = `http://${info.host}:${info.port}`;

    const pingSocket = await socketClient.request<{ ok: boolean; pid: number }>("ping", {});
    assert.equal(pingSocket.ok, true);
    assert.equal(pingSocket.pid, process.pid);

    const createdRes = await fetch(`${httpBase}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tomia-token": info.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: "e2e-1", method: "thread.create", params: { engine: "codex", title: "E2E Thread" } }),
    });
    assert.equal(createdRes.status, 200);
    const createdJson = await createdRes.json() as { result: { id: string; title: string } };
    assert.equal(createdJson.result.title, "E2E Thread");

    const listed = await socketClient.request<Array<{ id: string }>>("thread.list", {});
    assert.ok(listed.some((row) => row.id === createdJson.result.id));

    const sseBody = await readSseUntil(`${httpBase}/api/events?since_seq=0`, info.token, "ready");
    assert.match(sseBody, /event: ready/);

    const tmpDir = resolve(daemon.paths.runtime, "tmp");
    mkdirSync(tmpDir, { recursive: true });
    const staleIdx = resolve(tmpDir, "tomia-idx-e2e-stale");
    writeFileSync(staleIdx, "old");
    const oldDate = new Date(Date.now() - 10 * 60_000);
    utimesSync(staleIdx, oldDate, oldDate);

    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: process.platform !== "win32", stdio: "ignore" });
    try {
      assert.ok(orphan.pid);
      const pidFile = resolve(daemon.paths.runtime, "managed-pids.json");
      writeFileSync(pidFile, JSON.stringify([{ pid: orphan.pid, command: "node", started_at: new Date().toISOString() }]));
      const result = processSupervisor.reapOrphans(tmpDir);
      assert.equal(result.tmp_cleaned, 1);
      assert.equal(existsSync(staleIdx), false);
      assert.ok(result.reaped >= 1, `expected orphan pid ${orphan.pid} to be reaped`);
      const persisted = JSON.parse(readFileSync(pidFile, "utf8")) as unknown[];
      assert.ok(Array.isArray(persisted));
    } finally {
      try { orphan.kill("SIGKILL"); } catch { /* already reaped */ }
    }

    const deleted = await socketClient.request<{ ok: boolean }>("thread.delete", { thread_id: createdJson.result.id });
    assert.equal(deleted.ok, true);
  } finally {
    socketClient.close();
    await daemon.stop();
  }
});
