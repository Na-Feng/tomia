import type { ThreadInteractionMode, ThreadItemRecord, WorkspaceMode } from "./types.js";

export interface PromptSuggestionContext {
  assistantText: string;
  interactionMode?: ThreadInteractionMode;
  workspaceMode?: WorkspaceMode;
  items?: ThreadItemRecord[];
}

function cleanSuggestion(raw: string): string {
  return raw
    .replace(/^[\s"'`“”‘’\-—–:：,，、]+/, "")
    .replace(/[\s"'`“”‘’。？！?!,，；;]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractOfferedAction(text: string): string | undefined {
  const tail = text.slice(-420);
  const zh = /(?:是否需要我?|要不要我?|需要我(?:帮你|为你)?|我可以(?:帮你|继续|为你)|接下来可以|下一步可以)([^。？！?!\n]{4,36})/.exec(tail);
  if (zh?.[1]) {
    const cleaned = cleanSuggestion(zh[1].replace(/(?:吗|呢|吧)$/, ""));
    if (cleaned.length >= 4 && cleaned.length <= 36) return cleaned;
  }
  const en = /(?:would you like me to|want me to|shall i|should i|i can also)\s+([^.?!\n]{4,48})/i.exec(tail);
  if (en?.[1]) {
    const cleaned = cleanSuggestion(en[1]);
    if (cleaned.length >= 4 && cleaned.length <= 48) return cleaned;
  }
  return undefined;
}

function sliceLastTurnItems(items: ThreadItemRecord[] | undefined): ThreadItemRecord[] {
  if (!items || items.length === 0) return [];
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]!.kind === "user") return items.slice(i + 1);
  }
  return items;
}

export function predictNextPrompt(ctx: PromptSuggestionContext): string | undefined {
  const text = ctx.assistantText.trim();
  if (!text) return undefined;

  if (ctx.interactionMode === "plan") return "按上述方案开始实施";

  const turnItems = sliceLastTurnItems(ctx.items);
  let hasFailedShell = false;
  let hasEdit = false;
  let ranVerifyAfterEdit = false;
  let hasPendingTodo = false;

  for (const item of turnItems) {
    if (item.kind !== "tool") continue;
    const category = String(item.data.category ?? "");
    const name = String(item.data.name ?? "");
    if (category === "todo" || /^TodoWrite\b/i.test(name)) {
      const todos = Array.isArray(item.data.todos) ? item.data.todos as Array<{ status?: string }> : [];
      hasPendingTodo = todos.some((todo) => todo.status === "pending" || todo.status === "in_progress");
    }
    if (category === "edit") {
      hasEdit = true;
      ranVerifyAfterEdit = false;
    }
    if (category === "shell") {
      const exitCode = typeof item.data.exit_code === "number" ? item.data.exit_code : 0;
      if (exitCode !== 0) hasFailedShell = true;
      else if (hasEdit) ranVerifyAfterEdit = true;
    }
  }

  if (hasFailedShell) return "定位失败原因并修复后重新验证";
  if (hasPendingTodo) return "继续完成剩余任务";

  const offered = extractOfferedAction(text);
  if (offered) return offered;

  if (hasEdit) {
    return ranVerifyAfterEdit ? "检查边界情况并总结本次改动" : "运行测试并检查本次改动";
  }

  if (ctx.workspaceMode === "none") {
    if (text.includes("```")) return "补充使用示例和边界情况处理";
    if (text.length > 400) return "结合具体例子再展开说明一下";
    return "继续展开讲讲关键细节";
  }

  if (text.includes("```")) return "直接应用这部分改动并验证";
  return "基于以上分析给出具体改动方案";
}
