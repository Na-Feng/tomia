import type { ArtifactStore } from "./artifacts.js";
import type { Database } from "./db.js";
import { listWorkspaceChanges } from "./workspace.js";
import type { CollabRunRecord, EngineAdapter, SessionHandle, ThreadItemRecord, ThreadRecord, WorkspaceFileChange } from "./types.js";

export interface HandoffBuildResult {
  promptPrefix: string;
  summaryPreview: string;
  artifactUri?: string;
  stats: { turns: number; changed_files: number; pending_todos: number; has_compact_summary: boolean };
}

interface TodoLine {
  content: string;
  status: string;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function itemText(item: ThreadItemRecord): string {
  return String(item.data.text ?? "").trim();
}

function conversationEntries(items: ThreadItemRecord[], excludeLastUser: boolean): Array<{ role: "User" | "Assistant"; text: string }> {
  const rows = items.filter((item) => (item.kind === "user" || item.kind === "assistant") && itemText(item));
  if (excludeLastUser && rows.at(-1)?.kind === "user") rows.pop();
  return rows.map((item) => ({ role: item.kind === "user" ? "User" : "Assistant", text: itemText(item) }));
}

function formatEntry(entry: { role: "User" | "Assistant"; text: string }): string {
  return `${entry.role}:\n${entry.text}`;
}

function latestTodos(items: ThreadItemRecord[]): TodoLine[] {
  const source = [...items].reverse().find((item) => item.kind === "tool" && Array.isArray(item.data.todos));
  if (!source) return [];
  return (source.data.todos as unknown[]).map((raw) => {
    if (typeof raw !== "object" || raw === null) return undefined;
    const row = raw as Record<string, unknown>;
    const content = [row.content, row.step, row.task, row.title].find((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (!content) return undefined;
    return { content: content.trim(), status: String(row.status ?? "pending") };
  }).filter((item): item is TodoLine => Boolean(item));
}

function collabSection(db: Database, thread: ThreadRecord, artifacts: ArtifactStore): string {
  if (!thread.collab_run_id) return "";
  const run = db.get<CollabRunRecord>("collab_run", thread.collab_run_id);
  if (!run) return "";
  const latest = run.delivery_history.at(-1)?.verdict;
  const failed = latest?.checklist.filter((item) => item.status === "FAIL").map((item) => `${item.id} ${item.title}: ${item.evidence}`) ?? [];
  let reportExcerpt = "";
  if (run.report_artifact_uri) {
    try {
      reportExcerpt = artifacts.get(run.report_artifact_uri, { limit: 80 }).text.slice(0, 1800);
    } catch {
      reportExcerpt = "";
    }
  }
  return [
    "[Collab run handoff]",
    `Run ${run.id} finished as ${run.phase}. Requirement: ${run.requirement}`,
    run.plan ? `Plan: ${run.plan.spec_markdown.slice(0, 1200)}` : "",
    latest ? `Latest delivery verdict: ${latest.verdict}. ${latest.conclusion_markdown.slice(0, 800)}` : "",
    reportExcerpt ? `Final report excerpt (${run.report_artifact_uri}):\n${reportExcerpt}` : "",
    failed.length ? `Failed acceptance items:\n${failed.join("\n")}` : "",
  ].filter(Boolean).join("\n");
}

async function workspaceSection(thread: ThreadRecord): Promise<{ section: string; files: WorkspaceFileChange[] }> {
  if (thread.workspace_mode === "none" || thread.is_git === false || !thread.cwd) return { section: "", files: [] };
  try {
    const changes = await listWorkspaceChanges(thread.cwd, thread.base_commit, thread.workspace_mode);
    if (changes.files.length === 0) return { section: "", files: [] };
    const lines = changes.files.slice(0, 20).map((file) => `${file.status} ${file.path} (+${file.additions}/-${file.deletions})`);
    if (changes.files.length > 20) lines.push(`… and ${changes.files.length - 20} more files`);
    return {
      section: ["[Workspace changes]", ...(changes.branch ? [`Branch: ${changes.branch}`] : []), ...lines].join("\n"),
      files: changes.files,
    };
  } catch {
    return { section: "", files: [] };
  }
}

const DEFAULT_HANDOFF_MAX_CHARS = 24_000;
const DEFAULT_HANDOFF_MAX_ENTRIES = 60;
const RECENT_VERBATIM_ENTRIES = 8;
const OLDER_USER_EXCERPT_CHARS = 300;
const OLDER_ASSISTANT_EXCERPT_CHARS = 500;
const WORK_LEDGER_FILES_CAP = 20;
const WORK_LEDGER_COMMANDS_CAP = 10;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function workLedgerSection(items: ThreadItemRecord[]): string {
  const editedFiles: string[] = [];
  const commands: string[] = [];
  for (const item of items) {
    if (item.kind !== "tool") continue;
    const category = typeof item.data.category === "string" ? item.data.category : "";
    if (category === "edit") {
      const filePath = typeof item.data.file_path === "string" ? item.data.file_path.trim() : "";
      if (filePath) {
        const idx = editedFiles.indexOf(filePath);
        if (idx >= 0) editedFiles.splice(idx, 1);
        editedFiles.push(filePath);
      }
    } else if (category === "shell") {
      const command = typeof item.data.command === "string" ? oneLine(item.data.command) : "";
      if (!command) continue;
      const exitCode = typeof item.data.exit_code === "number" ? item.data.exit_code : undefined;
      const output = typeof item.data.output_text === "string" ? oneLine(item.data.output_text) : "";
      const exitLabel = exitCode === undefined ? "" : ` (exit ${exitCode})`;
      const failureHint = exitCode !== undefined && exitCode !== 0 && output ? ` -> ${clip(output, 160)}` : "";
      commands.push(`- \`${clip(command, 120)}\`${exitLabel}${failureHint}`);
    }
  }
  const filesTail = editedFiles.slice(-WORK_LEDGER_FILES_CAP);
  const commandsTail = commands.slice(-WORK_LEDGER_COMMANDS_CAP);
  if (filesTail.length === 0 && commandsTail.length === 0) return "";
  const lines = ["[Work ledger]"];
  if (filesTail.length > 0) lines.push(`Edited files: ${filesTail.join(", ")}`);
  if (commandsTail.length > 0) lines.push("Recent commands:", ...commandsTail);
  return lines.join("\n");
}

function recentConversationSection(artifacts: ArtifactStore, thread: ThreadRecord, items: ThreadItemRecord[], excludeLastUser: boolean, limits: { maxChars?: number; maxEntries?: number } = {}): { section: string; artifactUri?: string; turns: number; entries: Array<{ role: "User" | "Assistant"; text: string }> } {
  const entries = conversationEntries(items, excludeLastUser);
  if (entries.length === 0) return { section: "", turns: 0, entries };
  const maxChars = limits.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS;
  const newest = entries.slice(-(limits.maxEntries ?? DEFAULT_HANDOFF_MAX_ENTRIES));
  const verbatimStart = Math.max(0, newest.length - RECENT_VERBATIM_ENTRIES);
  const selected: string[] = [];
  let used = 0;
  let truncated = false;
  let condensed = false;
  let omitted = entries.length > newest.length;
  for (let index = newest.length - 1; index >= 0; index--) {
    const raw = newest[index]!;
    const excerptLimit = index < verbatimStart ? (raw.role === "User" ? OLDER_USER_EXCERPT_CHARS : OLDER_ASSISTANT_EXCERPT_CHARS) : undefined;
    const text = excerptLimit !== undefined && raw.text.length > excerptLimit ? (condensed = true, clip(raw.text, excerptLimit)) : raw.text;
    const entry = formatEntry({ role: raw.role, text });
    const remaining = maxChars - used;
    if (entry.length <= remaining) {
      selected.unshift(entry);
      used += entry.length + 2;
      continue;
    }
    if (selected.length === 0 && remaining > 200) {
      selected.unshift(clip(entry, remaining));
      truncated = true;
    }
    omitted = true;
    break;
  }
  let artifactUri: string | undefined;
  const artifactLine: string[] = [];
  if (omitted || truncated || condensed) {
    const fullTranscript = entries.map(formatEntry).join("\n\n");
    const artifact = artifacts.put("handoff", fullTranscript, thread.worker_id);
    artifactUri = artifact.uri;
    artifactLine.push(`Full transcript artifact: ${artifact.uri} (inspect with artifact_get)`);
  }
  const section = ["[Recent conversation]", ...artifactLine, selected.join("\n\n")].filter(Boolean).join("\n");
  return { section, ...(artifactUri ? { artifactUri } : {}), turns: entries.filter((entry) => entry.role === "User").length, entries };
}

export async function buildStructuredHandoff(options: { db: Database; artifacts: ArtifactStore; thread: ThreadRecord; excludeLastUser?: boolean }): Promise<HandoffBuildResult> {
  const { db, artifacts, thread } = options;
  const items = db.listThreadItems(thread.id);
  const sections: string[] = [];
  const collab = collabSection(db, thread, artifacts);
  if (collab) sections.push(collab);

  let hasCompact = false;
  if (thread.handoff_artifact_uri) {
    try {
      const compact = artifacts.get(thread.handoff_artifact_uri, { limit: 120 }).text;
      if (compact.trim()) {
        hasCompact = true;
        sections.push(["[Compacted summary]", `Artifact: ${thread.handoff_artifact_uri}`, clip(compact, 4000)].join("\n"));
      }
    } catch {
      hasCompact = false;
    }
  }

  const workspace = await workspaceSection(thread);
  if (workspace.section) sections.push(workspace.section);

  const ledger = workLedgerSection(items);
  if (ledger) sections.push(ledger);

  const todos = latestTodos(items).filter((todo) => todo.status !== "completed");
  if (todos.length) {
    const lines = todos.slice(0, 12).map((todo) => `- [${todo.status}] ${todo.content}`);
    if (todos.length > 12) lines.push(`- … and ${todos.length - 12} more`);
    sections.push(["[Open todos]", ...lines].join("\n"));
  }

  const recent = recentConversationSection(artifacts, thread, items, options.excludeLastUser === true, hasCompact ? { maxChars: 6_000, maxEntries: 8 } : {});
  if (recent.section) sections.push(recent.section);

  const error = [...items.slice(-10)].reverse().find((item) => item.kind === "notice" && item.data.kind === "error");
  const errorMessage = typeof error?.data.message === "string" ? error.data.message : "";
  if (errorMessage) sections.push(["[Last error context]", clip(errorMessage, 600)].join("\n"));

  if (sections.length === 0) {
    return { promptPrefix: "", summaryPreview: "", stats: { turns: 0, changed_files: 0, pending_todos: 0, has_compact_summary: false } };
  }
  const stats = { turns: recent.turns, changed_files: workspace.files.length, pending_todos: todos.length, has_compact_summary: hasCompact };
  const latestUser = [...recent.entries].reverse().find((entry) => entry.role === "User");
  const summaryParts = [
    `${stats.turns} 轮对话`,
    `${stats.changed_files} 个变更文件`,
    stats.pending_todos > 0 ? `${stats.pending_todos} 条待办` : "",
    stats.has_compact_summary ? "含压缩摘要" : "",
  ].filter(Boolean);
  const summaryPreview = [
    summaryParts.join(" · "),
    latestUser ? `最近请求：${clip(latestUser.text.replace(/\s+/g, " "), 160)}` : "",
    recent.artifactUri ? `完整 transcript：${recent.artifactUri}` : "",
  ].filter(Boolean).join("\n");
  return { promptPrefix: sections.join("\n\n"), summaryPreview, ...(recent.artifactUri ? { artifactUri: recent.artifactUri } : {}), stats };
}

export async function buildDeterministicCompactSummary(options: { db: Database; artifacts: ArtifactStore; thread: ThreadRecord; focus?: string }): Promise<{ summaryMarkdown: string; artifactUri: string }> {
  const { db, artifacts, thread } = options;
  const items = db.listThreadItems(thread.id);
  const entries = conversationEntries(items, false);
  const users = entries.filter((entry) => entry.role === "User").slice(-6);
  const assistants = entries.filter((entry) => entry.role === "Assistant").slice(-4);
  const workspace = await workspaceSection(thread);
  const todos = latestTodos(items).filter((todo) => todo.status !== "completed").slice(0, 20);
  const lines = [
    "# 会话压缩摘要",
    "",
    "## 目标与焦点",
    options.focus?.trim() || thread.title,
    "",
    "## 最近用户请求",
    ...(users.length ? users.map((entry, index) => `${index + 1}. ${clip(entry.text, 700)}`) : ["（无）"]),
    "",
    "## 最新助手结论",
    ...(assistants.length ? assistants.map((entry, index) => `${index + 1}. ${clip(entry.text, 900)}`) : ["（无）"]),
    "",
    "## 工作区变更",
    ...(workspace.files.length ? workspace.files.slice(0, 30).map((file) => `- ${file.status} ${file.path} (+${file.additions}/-${file.deletions})`) : ["（无）"]),
    "",
    "## 未完成待办",
    ...(todos.length ? todos.map((todo) => `- [${todo.status}] ${todo.content}`) : ["（无）"]),
    "",
  ];
  const summaryMarkdown = lines.join("\n");
  const artifact = artifacts.put("handoff", summaryMarkdown, thread.worker_id);
  return { summaryMarkdown, artifactUri: artifact.uri };
}

export const HOT_HANDOFF_MIN_CONTEXT_TOKENS = 20_000;
export const HOT_HANDOFF_MIN_HISTORY_CHARS = 4_000;
export const HOT_HANDOFF_TIMEOUT_MS = 30_000;

export function buildHotHandoffPrompt(focus?: string): string {
  return [
    "请基于当前对话上下文输出一份简洁、高保真的 Markdown 交接摘要，供下一个全新会话无缝继续工作。",
    "不要调用任何工具，不要寒暄，只输出摘要正文，包含：当前目标、已完成改动与关键文件路径、已确认的技术决策与排查结论、未完成事项与下一步建议。",
    focus?.trim() ? `重点关注方向：${focus.trim()}` : "",
  ].filter(Boolean).join("\n");
}

export function shouldRequestHotHandoff(thread: ThreadRecord, items: ThreadItemRecord[], forceForExplicitHandoff = false): boolean {
  if (thread.status === "ERROR" || !thread.engine_session_ref) return false;
  const conversation = items.filter((item) => item.kind === "user" || item.kind === "assistant");
  if (conversation.length === 0) return false;
  if (forceForExplicitHandoff) return true;
  if ((thread.usage?.context_tokens ?? 0) >= HOT_HANDOFF_MIN_CONTEXT_TOKENS) return true;
  const chars = conversation.reduce((sum, item) => sum + String(item.data.text ?? "").length, 0);
  return chars >= HOT_HANDOFF_MIN_HISTORY_CHARS;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("hot handoff timed out")), ms);
    timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

export async function requestHotHandoffFromSession(options: {
  adapter: EngineAdapter; handle: SessionHandle; ownsHandle: boolean; focus?: string; timeoutMs?: number;
}): Promise<{ ok: true; summary: string; source: "native_compact" | "model_prompt" } | { ok: false; reason: string }> {
  const timeoutMs = options.timeoutMs ?? HOT_HANDOFF_TIMEOUT_MS;
  try {
    if (typeof options.adapter.compact === "function") {
      try {
        const res = await withTimeout(options.adapter.compact(options.handle, options.focus?.trim() ? { focus: options.focus.trim() } : undefined), timeoutMs);
        if (res.summary?.trim()) return { ok: true, summary: res.summary.trim(), source: "native_compact" };
      } catch {
        if (!options.ownsHandle) return { ok: false, reason: "native compact unavailable on shared handle" };
      }
    }
    if (!options.ownsHandle) return { ok: false, reason: "model prompt strategy requires an isolated handle" };
    const consume = (async (): Promise<string> => {
      let text = "";
      for await (const event of options.adapter.events(options.handle)) {
        if (event.type === "message.completed") text = event.text;
        else if (event.type === "approval.requested" || event.type === "question.asked") throw new Error("hot handoff requested approval");
        else if (event.type === "turn.failed") throw new Error(event.message);
        else if (event.type === "turn.completed") return text;
      }
      throw new Error("session closed before hot handoff completed");
    })();
    void consume.catch(() => undefined);
    await options.adapter.sendTurn(options.handle, { text: buildHotHandoffPrompt(options.focus), messageId: `hot-handoff-${Date.now()}` });
    const summary = (await withTimeout(consume, timeoutMs)).trim();
    if (!summary) return { ok: false, reason: "hot handoff returned empty summary" };
    return { ok: true, summary, source: "model_prompt" };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function compactSessionNative(options: {
  adapter: EngineAdapter; activeHandle?: SessionHandle; openIsolated: () => Promise<SessionHandle>; focus?: string;
}): Promise<{ summary?: string }> {
  const focus = options.focus?.trim();
  const compactOptions = focus ? { focus } : undefined;
  if (options.activeHandle) {
    const result = await options.adapter.compact!(options.activeHandle, compactOptions);
    return { ...(result.summary ? { summary: result.summary } : {}) };
  }
  const handle = await options.openIsolated();
  try {
    const result = await options.adapter.compact!(handle, compactOptions);
    return { ...(result.summary ? { summary: result.summary } : {}) };
  } finally {
    await options.adapter.close(handle).catch(() => undefined);
  }
}

export async function hotHandoffForThread(options: {
  thread: ThreadRecord; items: ThreadItemRecord[]; adapter: EngineAdapter; artifacts: ArtifactStore;
  activeHandle?: SessionHandle; closeIdleActive: () => Promise<void>; openIsolated: () => Promise<SessionHandle>;
  focus?: string; explicit?: boolean; onFailure?: (reason: string) => void;
}): Promise<{ summary: string; artifactUri: string; source: string } | undefined> {
  if (!shouldRequestHotHandoff(options.thread, options.items, options.explicit === true)) return undefined;
  const focus = options.focus?.trim();
  let result: Awaited<ReturnType<typeof requestHotHandoffFromSession>> = { ok: false, reason: "unattempted" };
  if (options.activeHandle && typeof options.adapter.compact === "function") {
    result = await requestHotHandoffFromSession({ adapter: options.adapter, handle: options.activeHandle, ownsHandle: false, ...(focus ? { focus } : {}) });
  }
  if (!result.ok && options.thread.engine_session_ref) {
    await options.closeIdleActive();
    try {
      const handle = await options.openIsolated();
      try {
        result = await requestHotHandoffFromSession({ adapter: options.adapter, handle, ownsHandle: true, ...(focus ? { focus } : {}) });
      } finally {
        await options.adapter.close(handle).catch(() => undefined);
      }
    } catch (error) {
      options.onFailure?.(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }
  if (!result.ok) {
    options.onFailure?.(result.reason);
    return undefined;
  }
  const artifact = options.artifacts.put("handoff", result.summary, options.thread.worker_id);
  return { summary: result.summary, artifactUri: artifact.uri, source: result.source };
}
