import { test } from "node:test";
import assert from "node:assert/strict";
import type { ThreadRecord } from "../src/types.js";

test("first composer send starts while workspace refresh requests are still pending", async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } } });
  const pending: Array<() => void> = [];
  const calls: string[] = [];
  const thread = { id: "first-send", engine: "codex", title: "test", workspace_mode: "project", interaction_mode: "plan", cwd: process.cwd(), base_commit: "HEAD", worker_id: "w1", status: "RUNNING", created_at: "", updated_at: "" } as ThreadRecord;
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(String(options?.body)) as { method: string };
    calls.push(request.method);
    if (request.method.startsWith("workspace.")) {
      return new Promise<Response>((resolveResponse) => { pending.push(() => resolveResponse(Response.json({ result: request.method === "workspace.recent" ? [] : { branch: "main", files: [] } }))); });
    }
    return Response.json({ result: request.method === "thread.create" ? { ...thread, status: "IDLE" } : { thread, item: { seq: 1, thread_id: thread.id, kind: "user", data: { text: "plan this" }, created_at: "" } } });
  };
  try {
    const storeModule = "../src/ui/store.js";
    const { store } = await import(storeModule);
    store.setDraftWorkspace({ path: process.cwd(), valid: true, is_git: true, name: "test" });
    store.setDraftMode("project");
    store.setDraftInteractionMode("plan");
    const sending = store.sendFromComposer("plan this", []);
    for (let i = 0; i < 20 && !calls.includes("thread.send"); i++) await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    assert.ok(calls.includes("thread.send"), "workspace requests must not block first send");
    assert.equal(pending.length, 2);
    await sending;
  } finally {
    for (const release of pending) release();
    globalThis.fetch = originalFetch;
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
