import { rpc } from "./api";
import { store } from "./store";
import { pushToast } from "./toast";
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

export interface ThreadBatchSkip {
  id: string;
  reason: string;
}

export async function restoreThread(threadId: string): Promise<ThreadRecord> {
  const thread = await rpc<ThreadRecord>("thread.restore", { thread_id: threadId });
  await store.refreshThreads();
  store.bumpArchivedRevision();
  return thread;
}

export async function restoreThreadsBatch(threadIds: string[]): Promise<{ restored: ThreadRecord[]; skipped: ThreadBatchSkip[] }> {
  const res = await rpc<{ restored: ThreadRecord[]; skipped: ThreadBatchSkip[] }>("thread.restore_batch", { thread_ids: threadIds });
  await store.refreshThreads();
  store.bumpArchivedRevision();
  return res;
}

export async function restoreAndOpenThread(threadId: string): Promise<void> {
  const thread = await restoreThread(threadId);
  await store.selectThread(thread.id);
}

export async function archiveThreadWithUndo(thread: { id: string; title: string }): Promise<void> {
  await store.archiveThread(thread.id);
  pushToast(`已归档「${thread.title}」`, "ok", 5000, {
    label: "撤销",
    onClick: () => void restoreAndOpenThread(thread.id)
      .then(() => pushToast(`已恢复「${thread.title}」`, "ok"))
      .catch((err: unknown) => pushToast(err instanceof Error ? err.message : "撤销归档失败", "err")),
  });
}

export async function archiveThreadsBatch(threadIds: string[]): Promise<{ archived: string[]; skipped: ThreadBatchSkip[] }> {
  const res = await rpc<{ archived: string[]; skipped: ThreadBatchSkip[] }>("thread.archive_batch", { thread_ids: threadIds });
  const activeId = store.getSnapshot().activeThreadId;
  await store.refreshThreads();
  store.bumpArchivedRevision();
  if (activeId && res.archived.includes(activeId)) {
    const next = store.getSnapshot().threads[0]?.id;
    if (next) await store.selectThread(next);
    else store.startNewThreadDraft();
  }
  return res;
}

export async function deleteThread(threadId: string): Promise<void> {
  const activeId = store.getSnapshot().activeThreadId;
  await rpc("thread.delete", { thread_id: threadId });
  await store.refreshThreads();
  store.bumpArchivedRevision();
  if (activeId === threadId) {
    const next = store.getSnapshot().threads[0]?.id;
    if (next) await store.selectThread(next);
    else store.startNewThreadDraft();
  }
}

export async function deleteThreadsBatch(threadIds: string[]): Promise<{ deleted: string[]; skipped: ThreadBatchSkip[] }> {
  const activeId = store.getSnapshot().activeThreadId;
  const res = await rpc<{ deleted: string[]; skipped: ThreadBatchSkip[] }>("thread.delete_batch", { thread_ids: threadIds });
  await store.refreshThreads();
  store.bumpArchivedRevision();
  if (activeId && res.deleted.includes(activeId)) {
    const next = store.getSnapshot().threads[0]?.id;
    if (next) await store.selectThread(next);
    else store.startNewThreadDraft();
  }
  return res;
}

export async function purgeArchivedThreads(): Promise<{ deleted: string[]; skipped: ThreadBatchSkip[] }> {
  const res = await rpc<{ deleted: string[]; skipped: ThreadBatchSkip[] }>("thread.purge_archived", {});
  store.setArchivedCount(res.skipped.length);
  store.bumpArchivedRevision();
  return res;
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
  const archived = threads.filter((thread) => thread.status === "ARCHIVED");
  store.setArchivedCount(archived.length);
  return archived;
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
