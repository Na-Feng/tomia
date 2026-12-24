import type { ThreadItemRecord, ThreadRecord } from "../types.js";
import { toRelativeWorkspacePath, type TodoItem } from "../tool-meta.js";
import type { TurnSection } from "./outline.js";
import { isTodoTool, toolCategory } from "./timelineUtils.js";

export interface TurnFileSummary {
  path: string;
  additions: number;
  deletions: number;
  edits: number;
  created: boolean;
}

export interface LatestTodoSnapshot {
  todos: TodoItem[];
  done: number;
  total: number;
  current?: TodoItem;
  running: boolean;
}

export interface ConversationSearchHit {
  turnSeq: number;
  anchorId: string;
  itemSeq: number;
  snippet: string;
  kind: ThreadItemRecord["kind"];
}

export interface ThreadAttentionSummary {
  waiting: ThreadRecord[];
  running: ThreadRecord[];
  errored: ThreadRecord[];
}

export function extractTurnFileChanges(items: ThreadItemRecord[], cwd?: string): TurnFileSummary[] {
  const byPath = new Map<string, TurnFileSummary>();
  for (const item of items) {
    if (item.kind !== "tool" || toolCategory(item) !== "edit") continue;
    const raw = typeof item.data.file_path === "string" ? item.data.file_path.trim() : "";
    if (!raw) continue;
    const rel = cwd ? toRelativeWorkspacePath(cwd, raw) : raw;
    if (!rel || rel === ".") continue;
    const additions = Number(item.data.additions ?? 0) || 0;
    const deletions = Number(item.data.deletions ?? 0) || 0;
    const created = /^Write\b/i.test(String(item.data.name ?? ""));
    const existing = byPath.get(rel);
    if (existing) {
      existing.additions += additions;
      existing.deletions += deletions;
      existing.edits += 1;
    } else {
      byPath.set(rel, { path: rel, additions, deletions, edits: 1, created });
    }
  }
  return [...byPath.values()];
}

export function extractLatestTodos(items: ThreadItemRecord[]): LatestTodoSnapshot | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (!isTodoTool(item)) continue;
    const todos = (Array.isArray(item.data.todos) ? item.data.todos : []) as TodoItem[];
    if (todos.length === 0) return null;
    const done = todos.filter((todo) => todo.status === "completed").length;
    const current = todos.find((todo) => todo.status === "in_progress") ?? todos.find((todo) => todo.status === "pending");
    return { todos, done, total: todos.length, ...(current ? { current } : {}), running: item.data.status === "running" };
  }
  return null;
}

function itemSearchText(item: ThreadItemRecord): string {
  if (item.kind === "user" || item.kind === "assistant" || item.kind === "thinking") return String(item.data.text ?? "");
  if (item.kind === "notice") return String(item.data.message ?? "");
  if (item.kind === "tool") return [item.data.command, item.data.file_path, item.data.pattern, item.data.summary, item.data.output_text].filter(Boolean).join(" ");
  return "";
}

function buildSnippet(text: string, index: number, queryLen: number): string {
  const compact = text.replace(/\s+/g, " ");
  const start = Math.max(0, index - 24);
  const end = Math.min(compact.length, index + queryLen + 48);
  return `${start > 0 ? "…" : ""}${compact.slice(start, end)}${end < compact.length ? "…" : ""}`;
}

export function searchConversationTurns(turns: TurnSection[], query: string): ConversationSearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: ConversationSearchHit[] = [];
  for (const turn of turns) {
    const allItems = [turn.userItem, ...turn.bodyItems];
    for (const item of allItems) {
      const raw = itemSearchText(item);
      if (!raw) continue;
      const lower = raw.replace(/\s+/g, " ").toLowerCase();
      const idx = lower.indexOf(q);
      if (idx < 0) continue;
      hits.push({
        turnSeq: turn.seq,
        anchorId: turn.anchorId,
        itemSeq: item.seq,
        snippet: buildSnippet(raw, idx, q.length),
        kind: item.kind,
      });
      break;
    }
  }
  return hits;
}

export function summarizeThreadAttention(threads: ThreadRecord[]): ThreadAttentionSummary {
  const waiting: ThreadRecord[] = [];
  const running: ThreadRecord[] = [];
  const errored: ThreadRecord[] = [];
  for (const thread of threads) {
    if (thread.status === "WAITING_APPROVAL" || thread.status === "WAITING_INPUT") waiting.push(thread);
    else if (thread.status === "RUNNING") running.push(thread);
    else if (thread.status === "ERROR") errored.push(thread);
  }
  return { waiting, running, errored };
}

export function computeDocumentTitle(threads: ThreadRecord[], activeThread?: ThreadRecord, unreadCount = 0): string {
  const { waiting, running } = summarizeThreadAttention(threads);
  if (waiting.length > 0) return `(${waiting.length} 待处理) Tomia`;
  if (unreadCount > 0) return `(${unreadCount} 已完成) Tomia`;
  if (running.length > 0) return `● 运行中 (${running.length}) · Tomia`;
  if (activeThread?.title) return `${activeThread.title} · Tomia`;
  return "Tomia";
}

export const SIDEBAR_DIR_DEFAULT_LIMIT = 6;

export function selectVisibleThreadsInDir(
  threads: ThreadRecord[],
  options: {
    expanded: boolean;
    limit?: number;
    activeThreadId?: string | null;
    unreadIds?: Set<string>;
  },
): { visible: ThreadRecord[]; hiddenCount: number } {
  const limit = options.limit ?? SIDEBAR_DIR_DEFAULT_LIMIT;
  if (options.expanded || threads.length <= limit) {
    return { visible: threads, hiddenCount: 0 };
  }
  const visible = threads.filter((thread, index) => {
    if (index < limit) return true;
    if (options.activeThreadId && thread.id === options.activeThreadId) return true;
    if (thread.status === "RUNNING" || thread.status === "WAITING_APPROVAL" || thread.status === "WAITING_INPUT") return true;
    if (options.unreadIds?.has(thread.id)) return true;
    return false;
  });
  return { visible, hiddenCount: Math.max(0, threads.length - visible.length) };
}
