import { randomUUID } from "node:crypto";
import type { Database } from "./db.js";
import type { NoteRecord, TaskBrief, TurnReport } from "./types.js";

export function renderTaskBrief(task: TaskBrief): string {
  return [
    `# ${task.id}: ${task.title}`,
    `## 目标\n${task.goal}`,
    `## 验收标准\n${task.acceptance.map((item) => `- ${item}`).join("\n")}`,
    `## 可修改路径\n${task.scope.paths.map((item) => `- ${item}`).join("\n")}`,
    `## 非目标\n${task.non_goals.length ? task.non_goals.map((item) => `- ${item}`).join("\n") : "- 无"}`,
  ].join("\n\n");
}

export function renderTurnInput(task: TaskBrief, instruction: string, artifacts: string[], notes: string[], reinjectedRules?: string): string {
  return [
    renderTaskBrief(task),
    `# 本轮指令\n${instruction}`,
    artifacts.length ? `# 上游工件\n${artifacts.join("\n\n")}` : "",
    notes.length ? `# 相关项目笔记\n${notes.join("\n")}` : "",
    reinjectedRules ? `# 压缩后约束重注入\n${reinjectedRules}` : "",
  ].filter(Boolean).join("\n\n");
}

export function addNote(db: Database, projectRoot: string, sourceTask: string, body: string): NoteRecord {
  const note: NoteRecord = { id: randomUUID(), project_root: projectRoot, source_task: sourceTask, body, created_at: new Date().toISOString() };
  db.commit("note", note.id, note, "note.added", { note_id: note.id, task_id: sourceTask });
  return note;
}

export function relevantNotes(db: Database, projectRoot: string, task: TaskBrief): string[] {
  const words = `${task.title} ${task.goal}`.toLowerCase().split(/\W+/).filter((word) => word.length >= 3);
  return db.list<NoteRecord>("note")
    .filter((note) => note.project_root === projectRoot && words.some((word) => note.body.toLowerCase().includes(word)))
    .slice(-5).map((note) => `- [${note.source_task}] ${note.body}`);
}

export function turnReportInstruction(): string {
  return "结束时调用 report 工具，或用最后一个 JSON 对象回报：{status:done|blocked|needs_input,summary,artifacts?,question?}。";
}

export function parseTurnReport(text: string): TurnReport | undefined {
  const objects = text.match(/\{[\s\S]*?\}/g);
  if (!objects) return undefined;
  for (const object of objects.reverse()) {
    try {
      const value = JSON.parse(object) as Partial<TurnReport>;
      if (["done", "blocked", "needs_input"].includes(value.status ?? "") && typeof value.summary === "string") {
        return { status: value.status as TurnReport["status"], summary: value.summary, ...(value.artifacts ? { artifacts: value.artifacts } : {}), ...(value.question ? { question: value.question } : {}) };
      }
    } catch { /* malformed candidate is not a report */ }
  }
  return undefined;
}
