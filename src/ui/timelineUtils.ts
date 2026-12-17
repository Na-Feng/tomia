import type { ThreadItemRecord } from "../types.js";
import { classifyTool, toRelativeWorkspacePath } from "../tool-meta.js";
import { pathBaseName } from "./directoryPickerUtils.js";

export type TimelineEntry = { type: "single"; item: ThreadItemRecord } | { type: "explore"; items: ThreadItemRecord[] };

export function toolCategory(item: ThreadItemRecord): string {
  return typeof item.data.category === "string" ? item.data.category : classifyTool(String(item.data.name ?? ""));
}

export function isExploreTool(item: ThreadItemRecord): boolean {
  if (item.kind !== "tool") return false;
  const category = toolCategory(item);
  return category === "read" || category === "search";
}

export function isTodoTool(item: ThreadItemRecord): boolean {
  return item.kind === "tool" && (toolCategory(item) === "todo" || Array.isArray(item.data.todos));
}

export function groupTimelineEntries(items: ThreadItemRecord[]): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  for (const item of items) {
    if (isExploreTool(item)) {
      const prev = out.at(-1);
      if (prev?.type === "explore") prev.items.push(item);
      else out.push({ type: "explore", items: [item] });
    } else {
      out.push({ type: "single", item });
    }
  }
  return out;
}

function baseName(path: string): string {
  return pathBaseName(path);
}

export function toolItemPath(item: ThreadItemRecord, cwd?: string): string {
  const raw = String(item.data.file_path ?? item.data.pattern ?? item.data.summary ?? item.data.name ?? "");
  return cwd && raw.startsWith(cwd) ? toRelativeWorkspacePath(cwd, raw) : raw.replace(/^\.\//, "");
}

export function summarizeExploreGroup(items: ThreadItemRecord[], cwd?: string): string {
  const reads = items.filter((item) => toolCategory(item) === "read");
  const searches = items.filter((item) => toolCategory(item) === "search");
  const firstPath = reads[0] ? toolItemPath(reads[0], cwd) : "";
  const parts: string[] = [];
  if (reads.length === 1) parts.push(`查阅了 ${firstPath}`);
  else if (reads.length > 1) parts.push(`查阅了 ${baseName(firstPath)} 等 ${reads.length} 个文件`);
  if (searches.length === 1) parts.push(`搜索了 ${String(searches[0]?.data.pattern ?? toolItemPath(searches[0]!, cwd) ?? "引用")}`);
  else if (searches.length > 1) parts.push(`搜索了 ${searches.length} 处引用`);
  return parts.join("，") || `查阅了 ${items.length} 个文件`;
}

export function truncateParamPreview(raw: string, maxChars = 160): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length > maxChars) return `${cleaned.slice(0, maxChars - 1)}…`;
  return cleaned;
}

export function isTraceProcessItem(item: ThreadItemRecord): boolean {
  if (item.kind === "thinking" || item.kind === "tool") return true;
  return item.kind === "approval" && item.data.kind !== "question" && item.data.state !== "PENDING";
}

export interface PendingApprovalQueue {
  pendingItems: ThreadItemRecord[];
  activeItem?: ThreadItemRecord;
  activeId?: string;
  activeSeq?: number;
  queuedSeqs: Set<number>;
  queuedCount: number;
  queuedAllQuestions: boolean;
}

export function resolvePendingApprovalQueue(items: ThreadItemRecord[]): PendingApprovalQueue {
  const pendingItems = items.filter((item) => item.kind === "approval" && item.data.state === "PENDING");
  const activeItem = pendingItems[0];
  const queued = pendingItems.slice(1);
  return {
    pendingItems,
    ...(activeItem ? { activeItem, activeId: String(activeItem.data.approval_id ?? ""), activeSeq: activeItem.seq } : {}),
    queuedSeqs: new Set(queued.map((item) => item.seq)),
    queuedCount: queued.length,
    queuedAllQuestions: queued.length > 0 && queued.every((item) => item.data.kind === "question"),
  };
}

export interface ExecutionTraceGroup {
  type: "trace";
  items: ThreadItemRecord[];
}

export type TurnTimelineBlock =
  | { type: "item"; item: ThreadItemRecord }
  | ExecutionTraceGroup;

export function groupExecutionTraces(items: ThreadItemRecord[]): TurnTimelineBlock[] {
  const out: TurnTimelineBlock[] = [];
  for (const item of items) {
    if (isTraceProcessItem(item)) {
      const prev = out.at(-1);
      if (prev?.type === "trace") prev.items.push(item);
      else out.push({ type: "trace", items: [item] });
    } else {
      out.push({ type: "item", item });
    }
  }
  return out;
}

export interface TraceHeaderSummary {
  stepCount: number;
  totalDurationMs: number;
  running: boolean;
  latestSummary: string;
}

export function summarizeTraceHeader(items: ThreadItemRecord[], cwd?: string, liveThinkingText?: string): TraceHeaderSummary {
  const stepCount = items.length + (liveThinkingText ? 1 : 0);
  const totalDurationMs = items.reduce((sum, item) => {
    const ms = Number(item.data.duration_ms);
    return Number.isFinite(ms) && ms > 0 ? sum + ms : sum;
  }, 0);
  const running = Boolean(liveThinkingText) || items.some((item) => item.kind === "tool" && item.data.status === "running");
  let latestSummary = "";
  if (liveThinkingText) {
    latestSummary = truncateParamPreview(liveThinkingText.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "", 120) || "思考中…";
  } else {
    const lastRunning = [...items].reverse().find((item) => item.kind === "tool" && item.data.status === "running");
    const item = lastRunning ?? items.at(-1);
    if (item) {
      if (item.kind === "thinking") {
        latestSummary = truncateParamPreview(String(item.data.text ?? "").split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "", 120) || "已完成思考";
      } else if (item.kind === "tool") {
        const category = toolCategory(item);
        const path = toolItemPath(item, cwd);
        if (category === "shell") latestSummary = `执行 ${String(item.data.command ?? item.data.summary ?? item.data.name ?? "")}`;
        else if (category === "edit") latestSummary = `${/^Write\b/i.test(String(item.data.name ?? "")) ? "写入" : "编辑"} ${path}`;
        else if (category === "read") latestSummary = `查阅 ${path}`;
        else if (category === "search") latestSummary = `搜索 ${String(item.data.pattern ?? path)}`;
        else if (category === "todo") latestSummary = "更新任务进度";
        else latestSummary = String(item.data.summary ?? item.data.name ?? "tool");
        latestSummary = truncateParamPreview(latestSummary, 120);
      } else if (item.kind === "approval") {
        const state = String(item.data.state ?? "");
        latestSummary = `${state === "APPROVED" ? "已允许" : state === "DENIED" ? "已拒绝" : "已超时"}操作`;
      }
    }
  }
  return { stepCount, totalDurationMs, running, latestSummary };
}
