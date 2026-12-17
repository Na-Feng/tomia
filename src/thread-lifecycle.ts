import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import type { Database } from "./db.js";
import type { Logger } from "./log.js";
import type { RuntimePaths } from "./paths.js";
import type { ThreadManager } from "./threads.js";
import { removeWorktree } from "./git.js";
import { deleteThreadTurnSnapshots } from "./git-turn-snapshot.js";
import { isWithinDirectory } from "./platform.js";
import { buildDeterministicCompactSummary } from "./thread-handoff.js";
import type { ArtifactStore } from "./artifacts.js";
import { redact } from "./policy.js";
import type {
  EngineName, ProviderSource, ThreadExportResult, ThreadItemRecord, ThreadRecord, ThreadSearchHit, WorkerRecord,
} from "./types.js";

export interface ThreadLifecycleOptions {
  db: Database;
  paths: RuntimePaths;
  log: Logger;
  threads: ThreadManager;
  artifacts: ArtifactStore;
  isCollabRunning: (threadId: string) => boolean;
  onThreadDeleted?: (threadId: string) => void;
}

function snippetAround(text: string, query: string, radius = 120): string {
  const index = text.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) return text.slice(0, radius);
  const start = Math.max(0, index - Math.floor((radius - query.length) / 2));
  const end = Math.min(text.length, start + radius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ")}${end < text.length ? "…" : ""}`;
}

function safeFilename(title: string, threadId: string, ext: string): string {
  const base = title.replace(/[^\p{Letter}\p{Number}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "thread";
  return `${base}-${threadId.slice(0, 8)}.${ext}`;
}

export class ThreadLifecycleService {
  constructor(private readonly options: ThreadLifecycleOptions) {}

  search(query: string, options?: { include_archived?: boolean; limit?: number }): ThreadSearchHit[] {
    const limit = Math.min(50, Math.max(1, Math.floor(options?.limit ?? 20)));
    const threads = this.options.threads.list(Boolean(options?.include_archived));
    const base = (thread: ThreadRecord): Omit<ThreadSearchHit, "match_source"> => ({
      thread_id: thread.id, title: thread.title, status: thread.status,
      ...(thread.project_root ? { project_root: thread.project_root } : {}),
      engine: thread.engine, ...(thread.model ? { model: thread.model } : {}), updated_at: thread.updated_at,
    });
    const q = query.trim().toLowerCase();
    if (!q) {
      return threads.slice(0, limit).map((thread) => ({ ...base(thread), match_source: "title" as const }));
    }
    const hits = new Map<string, ThreadSearchHit>();
    for (const thread of threads) {
      if (thread.title.toLowerCase().includes(q)) hits.set(thread.id, { ...base(thread), match_source: "title" });
    }
    const visible = new Set(threads.map((thread) => thread.id));
    for (const row of this.options.db.searchThreadItems(q, limit * 3)) {
      if (!visible.has(row.thread_id)) continue;
      const thread = threads.find((item) => item.id === row.thread_id);
      if (!thread) continue;
      hits.set(row.thread_id, { ...base(thread), match_source: "message", item_seq: row.seq, snippet: snippetAround(row.text, q) });
    }
    return [...hits.values()]
      .sort((a, b) => {
        const priority = (hit: ThreadSearchHit) => (hit.match_source === "message" ? 0 : 1);
        return priority(a) - priority(b) || b.updated_at.localeCompare(a.updated_at);
      })
      .slice(0, limit);
  }

  async fork(input: {
    thread_id: string;
    up_to_seq?: number;
    engine?: EngineName;
    provider_source?: ProviderSource;
    provider_id?: string;
    magpie_base_url?: string;
    model?: string;
    effort?: string;
    title?: string;
  }): Promise<ThreadRecord> {
    const source = this.options.db.get<ThreadRecord>("thread", input.thread_id);
    if (!source) throw new Error(`Thread not found: ${input.thread_id}`);
    const created = await this.options.threads.create({
      engine: input.engine ?? source.engine,
      provider_source: input.provider_source ?? source.provider_source ?? "native",
      ...(input.provider_id ?? source.provider_id ? { provider_id: input.provider_id ?? source.provider_id } : {}),
      ...(input.magpie_base_url ?? source.magpie_base_url ? { magpie_base_url: input.magpie_base_url ?? source.magpie_base_url } : {}),
      ...(input.model ?? source.model ? { model: input.model ?? source.model } : {}),
      ...(input.effort ?? source.effort ? { effort: input.effort ?? source.effort } : {}),
      ...(source.workspace_mode === "none" ? {} : { project_root: source.project_root || source.cwd }),
      workspace_mode: source.workspace_mode === "none" ? "none" : "project",
      interaction_mode: source.interaction_mode === "plan" ? "plan" : source.interaction_mode === "fusion" ? "fusion" : "code",
      permission_mode: source.permission_mode ?? "ask",
      ...(source.interaction_mode === "fusion" && source.fusion_overrides ? { fusion_overrides: source.fusion_overrides } : {}),
      title: input.title?.trim() || `${source.title} (分支)`,
    });
    const items = this.options.db.listThreadItems(source.id, 0, 100000)
      .filter((item) => input.up_to_seq === undefined || item.seq <= input.up_to_seq)
      .filter((item) => !(item.kind === "approval" && item.data.state === "PENDING"))
      .filter((item) => !(item.kind === "notice" && item.data.kind === "queued_recovered"));
    const conversationCount = items.filter((item) => item.kind === "user" || item.kind === "assistant").length;
    let lastCopiedSeq = 0;
    this.options.db.transaction(() => {
      for (const item of items) {
        this.options.db.appendThreadItem(created.id, item.kind, item.data, item.item_key ? `fork:${item.item_key}` : undefined);
        lastCopiedSeq = Math.max(lastCopiedSeq, item.seq);
      }
      created.forked_from_thread_id = source.id;
      if (lastCopiedSeq > 0) created.forked_at_seq = lastCopiedSeq;
      created.needs_context_handoff = conversationCount > 0;
      if (source.handoff_artifact_uri) created.handoff_artifact_uri = source.handoff_artifact_uri;
      created.updated_at = new Date().toISOString();
      this.options.db.put("thread", created.id, created);
      const notice = this.options.db.appendThreadItem(created.id, "notice", {
        kind: "forked", source_thread_id: source.id, message: `已从「${source.title}」分叉创建新会话`,
      });
      this.options.db.append("thread.forked", { thread_id: created.id, source_thread_id: source.id, item: notice }, { worker_id: created.worker_id });
    });
    this.options.log.info("thread.forked", { thread_id: created.id, source_thread_id: source.id, copied_items: items.length, up_to_seq: input.up_to_seq });
    return created;
  }

  restore(threadId: string): ThreadRecord {
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);
    if (thread.status !== "ARCHIVED") throw new Error("仅已归档会话可以恢复");
    let notice: ThreadItemRecord | undefined;
    if (thread.workspace_mode === "worktree" && thread.cwd && !existsSync(thread.cwd)) {
      thread.workspace_mode = "project";
      thread.cwd = thread.project_root || this.options.paths.project;
      delete thread.branch;
      notice = this.options.db.appendThreadItem(threadId, "notice", { kind: "restored", message: "原隔离 Worktree 已清理，已恢复至项目目录继续会话。" });
    }
    const hasHistory = this.options.db.listThreadItems(threadId).some((item) => item.kind === "user" || item.kind === "assistant");
    thread.status = "IDLE";
    thread.engine_session_ref = undefined;
    thread.needs_context_handoff = hasHistory;
    thread.updated_at = new Date().toISOString();
    const worker = this.options.db.get<WorkerRecord>("worker", thread.worker_id);
    if (worker) {
      worker.status = "IDLE";
      worker.worktree = thread.cwd;
      this.options.db.put("worker", worker.id, worker);
    }
    this.options.db.commit("thread", thread.id, thread, "thread.restored", { thread_id: threadId, ...(notice ? { item: notice } : {}) }, { worker_id: thread.worker_id });
    this.options.log.info("thread.restored", { thread_id: threadId });
    return thread;
  }

  private isBusy(thread: ThreadRecord): boolean {
    return ["RUNNING", "WAITING_APPROVAL", "WAITING_INPUT"].includes(thread.status) || this.options.isCollabRunning(thread.id);
  }

  async deleteThread(threadId: string): Promise<{ ok: true; id: string }> {
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);
    if (this.isBusy(thread)) {
      throw new Error("请先停止会话后再删除");
    }
    const repoRoot = thread.project_root || this.options.paths.project;
    if (thread.workspace_mode === "none" && thread.cwd && existsSync(thread.cwd) && isWithinDirectory(resolve(this.options.paths.runtime, "chats"), thread.cwd)) {
      try { rmSync(thread.cwd, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    }
    if (!thread.pipeline_task_id && thread.workspace_mode === "worktree" && thread.cwd && thread.cwd !== repoRoot && existsSync(thread.cwd)) {
      try {
        await removeWorktree(repoRoot, thread.cwd, thread.branch ? { deleteBranch: thread.branch } : {});
      } catch (error) {
        this.options.log.warn("thread.delete.worktree_cleanup_failed", { thread_id: threadId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    this.options.db.transaction(() => {
      this.options.db.deleteThreadItems(threadId);
      deleteThreadTurnSnapshots(this.options.db, threadId);
      this.options.db.clearThreadQueue(threadId);
      for (const approval of this.options.db.list<{ id: string; worker_id?: string }>("approval")) {
        if (approval.worker_id === thread.worker_id || (thread.fusion_sidekick_worker_id && approval.worker_id === thread.fusion_sidekick_worker_id)) this.options.db.delete("approval", approval.id);
      }
      this.options.db.delete("worker", thread.worker_id);
      if (thread.fusion_sidekick_worker_id) this.options.db.delete("worker", thread.fusion_sidekick_worker_id);
      this.options.db.delete("thread", threadId);
      this.options.db.append("thread.deleted", { thread_id: threadId, was_archived: thread.status === "ARCHIVED" }, { worker_id: thread.worker_id });
    });
    this.options.onThreadDeleted?.(threadId);
    this.options.log.info("thread.deleted", { thread_id: threadId });
    return { ok: true, id: threadId };
  }

  async archiveThreadsBatch(threadIds: string[]): Promise<{ archived: string[]; skipped: Array<{ id: string; reason: string }> }> {
    const unique = [...new Set(threadIds)];
    const archived: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    for (const id of unique) {
      const thread = this.options.db.get<ThreadRecord>("thread", id);
      if (!thread) { skipped.push({ id, reason: "会话不存在" }); continue; }
      if (thread.status === "ARCHIVED") { skipped.push({ id, reason: "会话已归档" }); continue; }
      if (this.isBusy(thread)) { skipped.push({ id, reason: "会话正在运行或等待确认" }); continue; }
      try {
        await this.options.threads.archive(id);
        archived.push(id);
      } catch (error) {
        skipped.push({ id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    this.options.log.info("thread.archived_batch", { requested: unique.length, archived_count: archived.length, skipped_count: skipped.length });
    return { archived, skipped };
  }

  restoreThreadsBatch(threadIds: string[]): { restored: ThreadRecord[]; skipped: Array<{ id: string; reason: string }> } {
    const unique = [...new Set(threadIds)];
    const restored: ThreadRecord[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    for (const id of unique) {
      try {
        restored.push(this.restore(id));
      } catch (error) {
        skipped.push({ id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    this.options.log.info("thread.restored_batch", { requested: unique.length, restored_count: restored.length, skipped_count: skipped.length });
    return { restored, skipped };
  }

  async deleteThreadsBatch(threadIds: string[]): Promise<{ deleted: string[]; skipped: Array<{ id: string; reason: string }> }> {
    const unique = [...new Set(threadIds)];
    const deleted: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    for (const id of unique) {
      try {
        await this.deleteThread(id);
        deleted.push(id);
      } catch (error) {
        skipped.push({ id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    this.options.log.info("thread.deleted_batch", { requested: unique.length, deleted_count: deleted.length, skipped_count: skipped.length });
    return { deleted, skipped };
  }

  async purgeArchivedThreads(): Promise<{ deleted: string[]; skipped: Array<{ id: string; reason: string }> }> {
    const archivedIds = this.options.threads.list(true)
      .filter((thread) => thread.status === "ARCHIVED")
      .map((thread) => thread.id);
    const result = await this.deleteThreadsBatch(archivedIds);
    this.options.log.info("thread.archived_purged", { deleted_count: result.deleted.length, skipped_count: result.skipped.length });
    return result;
  }

  async compact(input: { thread_id: string; focus?: string }): Promise<{ thread: ThreadRecord; item: ThreadItemRecord; native: true; artifact_uri?: string; summary?: string }> {
    const existing = this.options.db.get<ThreadRecord>("thread", input.thread_id);
    if (!existing) throw new Error(`Thread not found: ${input.thread_id}`);
    if (existing.status === "ARCHIVED") throw new Error("已归档会话不能压缩上下文");
    if (["RUNNING", "WAITING_APPROVAL", "WAITING_INPUT"].includes(existing.status) || this.options.isCollabRunning(existing.id)) {
      throw new Error("当前回合正在执行或等待确认，请停止后再压缩上下文");
    }
    const { thread, summary } = await this.options.threads.nativeCompact(input.thread_id, input.focus);
    let artifactUri: string | undefined;
    if (summary?.trim()) artifactUri = this.options.artifacts.put("handoff", summary.trim(), thread.worker_id).uri;
    const focusNote = input.focus?.trim() ? `（重点：${input.focus.trim()}）` : "";
    const item = this.options.db.appendThreadItem(thread.id, "notice", {
      kind: "compacted", native: true,
      message: `已通过引擎原生压缩整理上下文${focusNote}`,
      ...(summary?.trim() ? { detail: summary.trim() } : {}),
      ...(artifactUri ? { artifact_uri: artifactUri } : {}),
    });
    this.options.db.commit("thread", thread.id, thread, "thread.compacted", { thread_id: thread.id, item, native: true, ...(artifactUri ? { artifact_uri: artifactUri } : {}) }, { worker_id: thread.worker_id });
    this.options.log.info("thread.compacted", { thread_id: thread.id, native: true });
    return { thread, item, native: true, ...(artifactUri ? { artifact_uri: artifactUri } : {}), ...(summary ? { summary } : {}) };
  }

  async handoff(input: {
    thread_id: string;
    focus?: string;
    engine?: EngineName;
    provider_source?: ProviderSource;
    provider_id?: string;
    magpie_base_url?: string;
    model?: string;
    effort?: string;
    title?: string;
  }): Promise<{ thread: ThreadRecord; artifact_uri: string; summary: string }> {
    const source = this.options.db.get<ThreadRecord>("thread", input.thread_id);
    if (!source) throw new Error(`Thread not found: ${input.thread_id}`);
    if (["RUNNING", "WAITING_APPROVAL", "WAITING_INPUT"].includes(source.status) || this.options.isCollabRunning(source.id)) {
      throw new Error("当前回合正在执行或等待确认，请停止后再交接");
    }
    const hot = await this.options.threads.generateHotHandoffSummary(source.id, { ...(input.focus?.trim() ? { focus: input.focus.trim() } : {}), explicit: true });
    let summaryMarkdown: string;
    let artifactUri: string;
    let hotSource = false;
    if (hot) {
      summaryMarkdown = hot.summary;
      artifactUri = hot.artifactUri;
      hotSource = true;
    } else {
      const fallback = await buildDeterministicCompactSummary({
        db: this.options.db, artifacts: this.options.artifacts, thread: source,
        ...(input.focus?.trim() ? { focus: input.focus.trim() } : {}),
      });
      summaryMarkdown = fallback.summaryMarkdown;
      artifactUri = fallback.artifactUri;
    }
    const created = await this.options.threads.create({
      engine: input.engine ?? source.engine,
      provider_source: input.provider_source ?? source.provider_source ?? "native",
      ...(input.provider_id ?? source.provider_id ? { provider_id: input.provider_id ?? source.provider_id } : {}),
      ...(input.magpie_base_url ?? source.magpie_base_url ? { magpie_base_url: input.magpie_base_url ?? source.magpie_base_url } : {}),
      ...(input.model ?? source.model ? { model: input.model ?? source.model } : {}),
      ...(input.effort ?? source.effort ? { effort: input.effort ?? source.effort } : {}),
      ...(source.workspace_mode === "none" ? {} : { project_root: source.project_root || source.cwd }),
      workspace_mode: source.workspace_mode === "none" ? "none" : "project",
      interaction_mode: source.interaction_mode === "plan" ? "plan" : source.interaction_mode === "fusion" ? "fusion" : "code",
      permission_mode: source.permission_mode ?? "ask",
      ...(source.interaction_mode === "fusion" && source.fusion_overrides ? { fusion_overrides: source.fusion_overrides } : {}),
      title: input.title?.trim() || `${source.title} (交接)`,
    });
    this.options.db.transaction(() => {
      created.handoff_artifact_uri = artifactUri;
      created.needs_context_handoff = true;
      created.forked_from_thread_id = source.id;
      created.updated_at = new Date().toISOString();
      this.options.db.put("thread", created.id, created);
      const notice = this.options.db.appendThreadItem(created.id, "notice", {
        kind: "handoff", message: hotSource ? `已由原模型生成交接摘要，从「${source.title}」开启新会话` : `原模型不可用，已使用结构化摘要从「${source.title}」交接至此新会话`, detail: summaryMarkdown, artifact_uri: artifactUri, hot_summary: hotSource,
      });
      this.options.db.append("thread.handed_off", { thread_id: created.id, source_thread_id: source.id, item: notice, artifact_uri: artifactUri }, { worker_id: created.worker_id });
    });
    this.options.log.info("thread.handed_off", { thread_id: created.id, source_thread_id: source.id, artifact_uri: artifactUri });
    return { thread: created, artifact_uri: artifactUri, summary: summaryMarkdown };
  }

  exportThread(threadId: string, options?: { format?: "markdown" | "json"; include_thinking?: boolean; include_tools?: boolean }): ThreadExportResult {
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);
    const includeThinking = options?.include_thinking === true;
    const includeTools = options?.include_tools !== false;
    const items = this.options.db.listThreadItems(threadId, 0, 100000).filter((item) => {
      if (item.kind === "thinking") return includeThinking;
      if (item.kind === "tool") return includeTools;
      return true;
    });
    if (options?.format === "json") {
      const content = redact(JSON.stringify({ thread, items }, null, 2));
      return { filename: safeFilename(thread.title, thread.id, "json"), mime_type: "application/json; charset=utf-8", content };
    }
    const lines: string[] = [
      `# ${thread.title}`, "",
      `- 工作目录：${thread.project_root || thread.cwd}`,
      `- 引擎/模型：${thread.engine}${thread.model ? ` · ${thread.model}` : ""}${thread.effort ? ` · ${thread.effort}` : ""}`,
      `- 创建时间：${thread.created_at}`,
    ];
    if (thread.usage) lines.push(`- 累计用量：输入 ${thread.usage.input_tokens} / 输出 ${thread.usage.output_tokens}${thread.usage.cost_usd ? ` · $${thread.usage.cost_usd.toFixed(4)}` : ""}`);
    lines.push("");
    for (const item of items) {
      if (item.kind === "user") {
        lines.push(`## 用户`, "", String(item.data.text ?? ""), "");
      } else if (item.kind === "assistant") {
        lines.push(`## 助手`, "", String(item.data.text ?? ""), "");
      } else if (item.kind === "thinking") {
        lines.push(`<details><summary>思考过程</summary>`, "", String(item.data.text ?? ""), "", `</details>`, "");
      } else if (item.kind === "tool") {
        lines.push(`<details><summary>工具 ${String(item.data.name ?? "tool")}</summary>`, "", "```", String(item.data.summary ?? "").slice(0, 1200), "```", "", `</details>`, "");
      } else if (item.kind === "notice") {
        lines.push(`> ${String(item.data.message ?? "")}`, "");
      }
    }
    return { filename: safeFilename(thread.title, thread.id, "md"), mime_type: "text/markdown; charset=utf-8", content: redact(lines.join("\n")) };
  }
}
