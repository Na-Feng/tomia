import { rpc } from "./api";
import { store } from "./store";
import type { ThreadExportResult, ThreadRecord, ThreadSearchHit } from "../types";

export async function searchThreads(query: string, includeArchived = false): Promise<ThreadSearchHit[]> {
  return rpc<ThreadSearchHit[]>("thread.search", { query, include_archived: includeArchived });
}

export async function forkThread(input: { thread_id: string; up_to_seq?: number; title?: string }): Promise<ThreadRecord> {
  const thread = await rpc<ThreadRecord>("thread.fork", input);
  await store.refreshThreads();
  await store.selectThread(thread.id);
  return thread;
}

export async function restoreThread(threadId: string): Promise<ThreadRecord> {
  const thread = await rpc<ThreadRecord>("thread.restore", { thread_id: threadId });
  await store.refreshThreads();
  return thread;
}

export async function restoreAndOpenThread(threadId: string): Promise<void> {
  const thread = await restoreThread(threadId);
  await store.selectThread(thread.id);
}

export async function deleteThread(threadId: string): Promise<void> {
  await rpc("thread.delete", { thread_id: threadId });
  await store.refreshThreads();
  if (store.getSnapshot().activeThreadId === threadId) store.startNewThreadDraft();
}

export async function exportThreadDownload(threadId: string, format: "markdown" | "json"): Promise<void> {
  const result = await rpc<ThreadExportResult>("thread.export", { thread_id: threadId, format });
  const blob = new Blob([result.content], { type: result.mime_type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = result.filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export async function listArchivedThreads(): Promise<ThreadRecord[]> {
  const threads = await rpc<ThreadRecord[]>("thread.list", { include_archived: true });
  return threads.filter((thread) => thread.status === "ARCHIVED");
}

export async function listSkills(threadId?: string, force?: boolean): Promise<import("../types").DiscoveredSkill[]> {
  return rpc<import("../types").DiscoveredSkill[]>("skills.list", { ...(threadId ? { thread_id: threadId } : {}), ...(force ? { force: true } : {}) });
}

export async function compactThread(threadId: string, focus?: string): Promise<void> {
  try {
    await rpc("thread.compact", { thread_id: threadId, ...(focus ? { focus } : {}) });
    await store.selectThread(threadId);
  } finally {
    store.clearThreadPhase(threadId);
  }
}

export async function handoffThread(input: { thread_id: string; focus?: string; title?: string }): Promise<ThreadRecord> {
  const res = await rpc<{ thread: ThreadRecord }>("thread.handoff", input);
  await store.refreshThreads();
  await store.selectThread(res.thread.id);
  return res.thread;
}

export async function listGitContextSources(threadId?: string): Promise<import("../types").GitContextSource[]> {
  const res = await rpc<{ sources: import("../types").GitContextSource[] }>("context.git_sources", { ...(threadId ? { thread_id: threadId } : {}) });
  return res.sources;
}

export async function attachGitContext(input: { thread_id?: string; kind: "unstaged" | "staged" | "commit"; ref?: string }): Promise<import("../types").ContextAttachment> {
  return rpc<import("../types").ContextAttachment>("context.git_attach", input);
}

export async function fetchUrlContextAttachment(url: string): Promise<import("../types").ContextAttachment> {
  return rpc<import("../types").ContextAttachment>("context.fetch_url", { url });
}

export async function openArtifactInInspector(uri: string, title: string): Promise<void> {
  await store.openArtifactPreview(uri, title);
}
