import type { ThreadItemRecord } from "../types.js";
import { classifyTool, toRelativeWorkspacePath } from "../tool-meta.js";
import { pathBaseName } from "./directoryPickerUtils.js";

export type TimelineEntry = { type: "single"; item: ThreadItemRecord } | { type: "explore"; items: ThreadItemRecord[] };

export function toolCategory(item: ThreadItemRecord): string {
  return typeof item.data.category === "string" ? item.data.category : classifyTool(String(item.data.name ?? ""));
}

const BARE_SHELL_NAMES = new Set(["bash", "shell", "exec", "execute", "commandexecution", "run_command", "run command", "powershell", "command", "tool"]);
const MUTATING_SHELL_RE = /(?:>>?|\b(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|tee|dd|kill|pkill|curl\s+-X|wget\s+-O)\b|sed\s+-i|git\s+(?:add|commit|push|pull|fetch|checkout|switch|merge|rebase|reset|stash|clean|branch\s+-[dDmM]|worktree\s+(?:add|remove)))/i;

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function unwrapShellCommand(raw: string): string {
  let cmd = raw.replace(/\s+/g, " ").trim();
  for (let i = 0; i < 3; i++) {
    const posix = cmd.match(/^(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:z|ba|da|a)?sh\s+-[a-z]*c\s+([\s\S]+)$/i);
    if (posix?.[1]) { cmd = stripOuterQuotes(posix[1]); continue; }
    const winCmd = cmd.match(/^cmd(?:\.exe)?\s+(?:\/[a-z]\s+)*\/c\s+([\s\S]+)$/i);
    if (winCmd?.[1]) { cmd = stripOuterQuotes(winCmd[1]); continue; }
    const ps = cmd.match(/^(?:powershell|pwsh)(?:\.exe)?\s+(?:-[a-z]+\s+)*-(?:command|c)\s+([\s\S]+)$/i);
    if (ps?.[1]) { cmd = stripOuterQuotes(ps[1]); continue; }
    break;
  }
  cmd = cmd.replace(/^(?:cd\s+(?:'[^']*'|"[^"]*"|\S+)\s*(?:&&|;)\s*)+/i, "");
  cmd = cmd.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/, "");
  return cmd.trim();
}

export function shellCommandIntent(rawCommand: string): { label: string; exploreKind?: "read" | "search" } | undefined {
  const full = rawCommand.replace(/\s+/g, " ").trim();
  if (!full) return undefined;
  const cmd = unwrapShellCommand(full);
  const readOnlySafe = !MUTATING_SHELL_RE.test(full);
  if (/^(?:ls|dir|tree|find|fd)\b/i.test(cmd)) return { label: "浏览目录结构", ...(readOnlySafe ? { exploreKind: "search" as const } : {}) };
  if (/^(?:grep|egrep|fgrep|rg|ag|git\s+grep)\b/i.test(cmd)) return { label: "搜索代码引用", ...(readOnlySafe ? { exploreKind: "search" as const } : {}) };
  if (/^(?:cat|head|tail|nl|bat|wc|sed\s+-n)\b/i.test(cmd)) return { label: "查阅文件内容", ...(readOnlySafe ? { exploreKind: "read" as const } : {}) };
  if (/^git\s+status\b/i.test(cmd)) return { label: "查看仓库状态", ...(readOnlySafe ? { exploreKind: "read" as const } : {}) };
  if (/^git\s+(?:diff|show)\b/i.test(cmd)) return { label: "查看代码变更", ...(readOnlySafe ? { exploreKind: "read" as const } : {}) };
  if (/^git\s+(?:log|tag|branch(?:\s|$)(?!-[dDmM]))\b/i.test(cmd)) return { label: "查看仓库历史", ...(readOnlySafe ? { exploreKind: "read" as const } : {}) };
  if (/^git\s+/i.test(cmd)) return { label: "执行 Git 操作" };
  if (/(?:^|&&\s*|;\s*)(?:npm\s+(?:test|run\s+test)|pnpm\s+test|yarn\s+test|npx\s+(?:vitest|jest|tsx\s+--test)|pytest|go\s+test|cargo\s+test)\b/i.test(cmd)) return { label: "运行测试" };
  if (/(?:^|&&\s*|;\s*)(?:npm\s+run\s+build|pnpm\s+(?:run\s+)?build|yarn\s+build|vite\s+build|tsc(?:\s|$)|go\s+build|cargo\s+build)\b/i.test(cmd)) return { label: "执行构建" };
  if (/(?:^|&&\s*|;\s*)(?:npm\s+run\s+(?:check|typecheck|lint)|pnpm\s+(?:run\s+)?(?:check|typecheck|lint)|eslint|ruff|flake8|cargo\s+check)\b/i.test(cmd)) return { label: "运行代码检查" };
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:install|ci|add|remove)\b/i.test(cmd)) return { label: "管理项目依赖" };
  if (/^(?:pgrep|ps|lsof|which|command\s+-v|uname|sw_vers|pwd|echo|node\s+-v|npm\s+-v|python3?\s+--version)\b/i.test(cmd)) return { label: "检查运行环境", ...(readOnlySafe ? { exploreKind: "read" as const } : {}) };
  return undefined;
}

function isSyntheticShellSummary(text: string, name: string, command: string): boolean {
  const lower = text.toLowerCase();
  if (BARE_SHELL_NAMES.has(lower)) return true;
  if (name && lower === name.toLowerCase()) return true;
  if (command && text === command) return true;
  if (name && lower.startsWith(`${name.toLowerCase()}:`)) return true;
  const colon = text.match(/^([A-Za-z0-9_.-]+):\s*([\s\S]+)$/);
  if (colon) {
    const prefix = colon[1]!.toLowerCase();
    const rest = colon[2]!.trim();
    if (BARE_SHELL_NAMES.has(prefix)) return true;
    if (command && (rest === command || (rest.length >= 60 && command.startsWith(rest.slice(0, 110))))) return true;
  }
  return false;
}

export function shellDisplayLabel(item: ThreadItemRecord): string {
  const name = String(item.data.name ?? "").trim();
  const command = String(item.data.command ?? "").replace(/\s+/g, " ").trim();
  const candidates = [item.data.summary, item.data.description, item.data.title];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const text = raw.replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (isSyntheticShellSummary(text, name, command)) continue;
    return text;
  }
  const intent = command ? shellCommandIntent(command) : undefined;
  if (intent) return intent.label;
  return "执行终端命令";
}

function exploreItemKind(item: ThreadItemRecord): "read" | "search" | undefined {
  if (item.kind !== "tool") return undefined;
  const category = toolCategory(item);
  if (category === "read" || category === "search") return category;
  if (category === "shell") {
    const failed = item.data.status === "interrupted" || (typeof item.data.exit_code === "number" && item.data.exit_code !== 0);
    if (failed) return undefined;
    const command = String(item.data.command ?? item.data.summary ?? "");
    return shellCommandIntent(command)?.exploreKind;
  }
  return undefined;
}

export function isExploreTool(item: ThreadItemRecord): boolean {
  return exploreItemKind(item) !== undefined;
}

export function isTodoTool(item: ThreadItemRecord): boolean {
  return item.kind === "tool" && (toolCategory(item) === "todo" || Array.isArray(item.data.todos) || Boolean(item.data.todo_op));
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
  const nativeReads = items.filter((item) => toolCategory(item) === "read");
  const nativeSearches = items.filter((item) => toolCategory(item) === "search");
  const shellItems = items.filter((item) => toolCategory(item) === "shell");
  const shellReads = shellItems.filter((item) => exploreItemKind(item) === "read");
  const shellSearches = shellItems.filter((item) => exploreItemKind(item) === "search");
  const firstPath = nativeReads[0] ? toolItemPath(nativeReads[0], cwd) : "";
  const parts: string[] = [];
  if (nativeReads.length === 1) parts.push(`查阅了 ${firstPath}`);
  else if (nativeReads.length > 1) parts.push(`查阅了 ${baseName(firstPath)} 等 ${nativeReads.length} 个文件`);
  if (nativeSearches.length === 1) parts.push(`搜索了 ${String(nativeSearches[0]?.data.pattern ?? toolItemPath(nativeSearches[0]!, cwd) ?? "引用")}`);
  else if (nativeSearches.length > 1) parts.push(`搜索了 ${nativeSearches.length} 处引用`);
  if (shellItems.length > 0 && nativeReads.length === 0 && nativeSearches.length === 0) {
    if (shellItems.length === 1) return shellDisplayLabel(shellItems[0]!);
    const sParts: string[] = [];
    if (shellReads.length > 0) sParts.push(`查阅 ${shellReads.length} 项`);
    if (shellSearches.length > 0) sParts.push(`搜索 ${shellSearches.length} 项`);
    return `探索代码库（${sParts.join("，") || `${shellItems.length} 步`}）`;
  }
  if (shellItems.length > 0) {
    parts.push(`探索了 ${shellItems.length} 处`);
  }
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

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function tracePhaseDurationMs(items: ThreadItemRecord[]): number {
  let sumMs = 0;
  let minStart: number | undefined;
  let maxEnd: number | undefined;
  for (const item of items) {
    const rawDuration = Number(item.data.duration_ms);
    const dur = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;
    sumMs += dur;
    if (item.kind !== "tool" && item.kind !== "thinking") continue;
    const startedMs = parseTimestampMs(item.data.started_at);
    const createdMs = parseTimestampMs(item.created_at);
    let itemStart: number | undefined;
    let itemEnd: number | undefined;
    if (item.kind === "tool") {
      itemStart = startedMs ?? createdMs;
      itemEnd = itemStart !== undefined ? itemStart + dur : undefined;
    } else {
      itemEnd = createdMs;
      itemStart = createdMs !== undefined ? createdMs - dur : undefined;
    }
    if (itemStart !== undefined) minStart = minStart === undefined ? itemStart : Math.min(minStart, itemStart);
    if (itemEnd !== undefined) maxEnd = maxEnd === undefined ? itemEnd : Math.max(maxEnd, itemEnd);
  }
  const spanMs = minStart !== undefined && maxEnd !== undefined && maxEnd > minStart ? maxEnd - minStart : 0;
  return Math.max(sumMs, spanMs);
}

export function summarizeTraceHeader(items: ThreadItemRecord[], cwd?: string, liveThinkingText?: string): TraceHeaderSummary {
  const stepCount = items.length + (liveThinkingText ? 1 : 0);
  const totalDurationMs = tracePhaseDurationMs(items);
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
        if (category === "shell") latestSummary = shellDisplayLabel(item);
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
