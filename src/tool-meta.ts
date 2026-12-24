export type ToolCategory = "edit" | "shell" | "read" | "search" | "todo" | "web" | "image" | "other";
export type TodoItemStatus = "pending" | "in_progress" | "completed";
export type TodoItem = { content: string; status: TodoItemStatus };

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Rec : undefined;
}

function firstString(obj: Rec | undefined, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj?.[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function lines(text: string): string[] {
  if (!text) return [];
  const parts = text.replace(/\r\n/g, "\n").split("\n");
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

function capText(text: string, maxChars: number, maxLines: number): string {
  const sliced = text.split("\n").slice(0, maxLines).join("\n");
  return sliced.length > maxChars ? `${sliced.slice(0, maxChars)}…` : sliced;
}

export function toRelativeWorkspacePath(cwd: string, rawPath: string): string {
  const root = cwd.replace(/\\/g, "/").replace(/\/+$/g, "");
  let path = rawPath.replace(/\\/g, "/");
  if (path === root) return ".";
  if (root && path.startsWith(`${root}/`)) path = path.slice(root.length + 1);
  while (path.startsWith("./")) path = path.slice(2);
  return path;
}

export function classifyTool(name: string): ToolCategory {
  if (/^(TodoWrite|todo_write|update_plan|write_todos|TaskCreate|TaskUpdate)\b/i.test(name)) return "todo";
  if (/^(?:mcp__tomia__|mcp:tomia:|tomia\/)?(?:generate_image|list_image_models)\b/i.test(name)) return "image";
  if (/^(Edit|Write|MultiEdit|NotebookEdit|apply_patch|fileChange|write_to_file|replace_file_content|multi_replace_file_content)\b/i.test(name)) return "edit";
  if (/^(Bash|shell|exec|execute|commandExecution|run_command|PowerShell)\b/i.test(name)) return "shell";
  if (/^(Read|view_file|view_file_outline|view_code_item|LS|list_dir|read)\b/i.test(name)) return "read";
  if (/^(Grep|Glob|find|find_by_name|grep_search|search|ripgrep)\b/i.test(name)) return "search";
  if (/^(WebFetch|WebSearch|webSearch|read_url_content|search_web)\b/i.test(name)) return "web";
  return "other";
}

function multisetDiff(oldText: string, newText: string): { additions: number; deletions: number; preview: string } {
  const oldLines = lines(oldText);
  const newLines = lines(newText);
  const oldCounts = new Map<string, number>();
  for (const line of oldLines) oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of newLines) {
    const count = oldCounts.get(line) ?? 0;
    if (count > 0) oldCounts.set(line, count - 1);
    else added.push(line);
  }
  const removed: string[] = [];
  for (const line of oldLines) {
    const count = oldCounts.get(line) ?? 0;
    if (count > 0) {
      oldCounts.set(line, count - 1);
      removed.push(line);
    }
  }
  const preview = [...removed.map((line) => `- ${line}`), ...added.map((line) => `+ ${line}`)].join("\n");
  return { additions: added.length, deletions: removed.length, preview };
}

function patchStats(patch: string): { additions: number; deletions: number; preview: string } {
  let additions = 0;
  let deletions = 0;
  const preview: string[] = [];
  for (const line of lines(patch)) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      additions++;
      preview.push(`+ ${line.slice(1).replace(/^ /, "")}`);
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deletions++;
      preview.push(`- ${line.slice(1).replace(/^ /, "")}`);
    }
  }
  return { additions, deletions, preview: preview.join("\n") };
}

function mergeEditPart(total: { additions: number; deletions: number; previews: string[] }, part: { additions: number; deletions: number; preview: string }): void {
  total.additions += part.additions;
  total.deletions += part.deletions;
  if (part.preview) total.previews.push(part.preview);
}


function changeRows(value: unknown): Rec[] {
  if (Array.isArray(value)) return value.map((row) => rec(row)).filter((row): row is Rec => Boolean(row));
  const obj = rec(value);
  if (!obj) return [];
  return Object.entries(obj).map(([path, row]) => ({ path, ...(rec(row) ?? {}) }));
}

function extractEditMeta(input: unknown): Record<string, unknown> {
  const obj = rec(input);
  if (!obj) return {};
  const total = { additions: 0, deletions: 0, previews: [] as string[] };
  const oldText = firstString(obj, ["old_string", "TargetContent"]);
  const newText = firstString(obj, ["new_string", "ReplacementContent"]);
  if (oldText !== undefined || newText !== undefined) mergeEditPart(total, multisetDiff(oldText ?? "", newText ?? ""));
  if (Array.isArray(obj.edits)) {
    for (const edit of obj.edits) {
      const row = rec(edit);
      if (!row) continue;
      mergeEditPart(total, multisetDiff(String(row.old_string ?? row.TargetContent ?? ""), String(row.new_string ?? row.ReplacementContent ?? "")));
    }
  }
  const content = firstString(obj, ["content", "CodeContent"]);
  if (content !== undefined && oldText === undefined && !Array.isArray(obj.edits)) {
    mergeEditPart(total, { additions: lines(content).length, deletions: 0, preview: lines(content).map((line) => `+ ${line}`).join("\n") });
  }
  const patch = firstString(obj, ["patch", "diff"]);
  if (patch) mergeEditPart(total, patchStats(patch));
  for (const row of changeRows(obj.changes)) {
    const text = firstString(row, ["diff", "patch"]);
    if (text) mergeEditPart(total, patchStats(text));
  }
  const recognized = oldText !== undefined || newText !== undefined || Array.isArray(obj.edits) || content !== undefined || Boolean(patch) || changeRows(obj.changes).length > 0;
  const out: Record<string, unknown> = {};
  if (recognized) {
    out.additions = total.additions;
    out.deletions = total.deletions;
  }
  const preview = total.previews.join("\n");
  if (preview) out.patch_preview = capText(preview, 3000, 60);
  return out;
}

function normalizeTodoStatus(value: unknown): TodoItemStatus {
  const status = String(value ?? "").toLowerCase();
  if (status === "done" || status === "completed") return "completed";
  if (status === "in_progress" || status === "running" || status === "active") return "in_progress";
  return "pending";
}

function extractTodos(input: unknown): TodoItem[] | undefined {
  const obj = rec(input);
  const raw = obj?.todos ?? obj?.plan ?? obj?.items;
  if (!Array.isArray(raw)) return undefined;
  const todos = raw.map((item) => {
    const row = rec(item);
    if (!row) return undefined;
    const content = firstString(row, ["content", "step", "task", "title"]);
    if (!content) return undefined;
    return { content, status: normalizeTodoStatus(row.status) };
  }).filter((item): item is TodoItem => Boolean(item));
  return todos.length ? todos : undefined;
}

function pathFrom(obj: Rec | undefined): string | undefined {
  const direct = firstString(obj, ["file_path", "path", "TargetFile", "AbsolutePath", "notebook_path"]);
  if (direct) return direct;
  for (const change of changeRows(obj?.changes)) {
    const path = firstString(change, ["path", "file_path", "TargetFile", "AbsolutePath"]);
    if (path) return path;
  }
  return undefined;
}

function commandFrom(obj: Rec | undefined): string | undefined {
  const value = obj?.command ?? obj?.CommandLine ?? obj?.cmd ?? obj?.commandLine;
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) return value.join(" ");
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function extractToolStartMeta(name: string, input: unknown, cwd: string): Record<string, unknown> {
  const obj = rec(input);
  const category = classifyTool(name);
  const meta: Record<string, unknown> = { category };
  const rawPath = pathFrom(obj);
  if (rawPath) meta.file_path = toRelativeWorkspacePath(cwd, rawPath);
  const command = commandFrom(obj);
  if (command) meta.command = command;
  const pattern = firstString(obj, ["pattern", "query", "glob", "Query"]);
  if (pattern) meta.pattern = pattern;
  if (category === "edit") Object.assign(meta, extractEditMeta(obj));
  if (category === "todo") {
    const todos = extractTodos(obj);
    if (todos) meta.todos = todos;
  }
  if (category === "image") {
    if (/list_image_models\b/i.test(name)) {
      meta.summary = "查询可用生图模型";
    } else {
      const prompt = firstString(obj, ["prompt"]);
      const verb = obj?.mode === "edit" || (Array.isArray(obj?.input_images) && obj.input_images.length > 0) ? "编辑图片" : "生成图片";
      meta.summary = prompt ? `${verb}: ${prompt.trim().slice(0, 100)}` : verb;
    }
    return meta;
  }
  if (category === "shell") {
    const semantic = firstString(obj, ["toolSummary", "description", "title"])?.replace(/\s+/g, " ").trim();
    const normCmd = command?.replace(/\s+/g, " ").trim();
    meta.summary = semantic && semantic !== normCmd && semantic.toLowerCase() !== name.toLowerCase()
      ? semantic.slice(0, 120)
      : name;
    return meta;
  }
  const target = meta.file_path ?? meta.command ?? meta.pattern ?? firstString(obj, ["url"]);
  meta.summary = typeof target === "string" && target.trim() ? `${name}: ${target.trim().slice(0, 120)}` : name;
  return meta;
}

function cleanOutputText(output: unknown): string | undefined {
  if (typeof output === "string") return capText(output, 4000, 200);
  const obj = rec(output);
  if (!obj) return undefined;
  const aggregated = firstString(obj, ["aggregatedOutput", "aggregated_output"]);
  if (aggregated) return capText(aggregated, 4000, 200);
  const stdout = firstString(obj, ["stdout"]);
  const stderr = firstString(obj, ["stderr"]);
  if (stdout || stderr) {
    const separator = stdout && stderr && !stdout.endsWith("\n") ? "\n" : "";
    return capText(`${stdout ?? ""}${separator}${stderr ?? ""}`, 4000, 200);
  }
  const text = firstString(obj, ["output", "output_text", "text", "result"]);
  return text ? capText(text, 4000, 200) : undefined;
}

function numericField(obj: Rec | undefined, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = obj?.[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

export function extractToolCompleteMeta(name: string, output: unknown, existing: Record<string, unknown>, cwd: string, durationMs?: number): Record<string, unknown> {
  const obj = rec(output);
  const meta: Record<string, unknown> = {};
  const exitCode = numericField(obj, ["exitCode", "exit_code", "code"]);
  if (exitCode !== undefined) meta.exit_code = exitCode;
  const duration = numericField(obj, ["durationMs", "duration_ms"]) ?? durationMs;
  if (duration !== undefined) meta.duration_ms = Math.max(0, Math.round(duration));
  const outputText = cleanOutputText(output);
  if (outputText) meta.output_text = outputText;
  if (!existing.file_path) {
    const rawPath = pathFrom(obj);
    if (rawPath) meta.file_path = toRelativeWorkspacePath(cwd, rawPath);
  }
  if (classifyTool(name) === "edit" && (!existing.patch_preview || existing.additions === undefined || existing.deletions === undefined)) {
    const extracted = extractEditMeta(obj);
    if (!existing.patch_preview && extracted.patch_preview) meta.patch_preview = extracted.patch_preview;
    if (existing.additions === undefined && extracted.additions !== undefined) meta.additions = extracted.additions;
    if (existing.deletions === undefined && extracted.deletions !== undefined) meta.deletions = extracted.deletions;
  }
  return meta;
}
