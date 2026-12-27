import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { emptySpend } from "./budget.js";
import { hashToken, type Database } from "./db.js";
import { redact } from "./policy.js";
import type { PipelineSpec, ProjectConfig, RunRecord, SessionRecord, StageSpec, TaskBrief, TaskRecord, TurnReport, WorkerRecord } from "./types.js";
import { pathsOverlap } from "./policy.js";
import { readProcessCommandLine } from "./process-supervisor.js";

export function taskStreamKey(runId: string, taskId: string): string {
  return `ptask:${runId}:${taskId}`;
}

export function newTaskRecord(runId: string, brief: TaskBrief, base: string, firstStage: string): TaskRecord {
  return {
    id: `${runId}:${brief.id}`, run_id: runId, brief_id: brief.id, brief, status: "READY", stage: firstStage, bounces: {}, attempts: {},
    base_commit: base, head_commit: "", worktree: "", branch: "", spend: emptySpend(),
    findings: [], finding_history: [], unsolved: [], unstable_tests: [],
  };
}

export function roundOf(task: TaskRecord): number {
  return Object.values(task.bounces).reduce((sum, count) => sum + count, 0) + 1;
}

export function bounceLimitReached(task: TaskRecord, stage: StageSpec): boolean {
  return (task.bounces[stage.id] ?? 0) >= stage.max_bounces;
}

export function parseReport(turn: { text: string; structured?: unknown; toolReport?: TurnReport }, fallback: (text: string) => TurnReport | undefined): TurnReport | undefined {
  if (turn.toolReport) return turn.toolReport;
  if (turn.structured && typeof turn.structured === "object") return turn.structured as TurnReport;
  return fallback(turn.text);
}

export function parseJsonObject(text: string): unknown {
  const matches = text.match(/\{[\s\S]*\}/g);
  if (!matches) throw new Error("No JSON object in reviewer output");
  for (const candidate of matches.reverse()) {
    try { return JSON.parse(candidate); } catch { /* try next candidate */ }
  }
  throw new Error("Reviewer output is not valid JSON");
}

export function ensureWorkerToken(db: Database, tokens: Map<string, string>, rawTokens: Map<string, string>, worker: WorkerRecord): string {
  const existing = rawTokens.get(worker.id);
  if (existing) return existing;
  const token = randomBytes(32).toString("hex");
  rawTokens.set(worker.id, token);
  tokens.set(hashToken(token), worker.id);
  const session = db.list<SessionRecord>("session").find((item) => item.worker_id === worker.id);
  if (session) {
    session.token_hash = hashToken(token);
    db.put("session", session.id, session);
  } else {
    const created: SessionRecord = { id: randomUUID(), worker_id: worker.id, engine: worker.engine, token_hash: hashToken(token), compacted_count: 0, tokens_used: 0 };
    db.put("session", created.id, created);
  }
  return token;
}

export function commandLineMatchesEngine(commandLine: string, engine: string): boolean {
  const token = engine === "claude-code" ? "claude" : engine === "antigravity" ? "agy" : engine;
  for (let at = commandLine.indexOf(token); at >= 0; at = commandLine.indexOf(token, at + token.length)) {
    const before = at === 0 ? "" : commandLine[at - 1] ?? "";
    const after = commandLine[at + token.length] ?? "";
    if (!/[\w-]/.test(before) && !/\w/.test(after)) return true;
  }
  return false;
}

export function looksLikeEngineProcess(pid: number, engine: string): boolean {
  try {
    process.kill(pid, 0);
    return commandLineMatchesEngine(readProcessCommandLine(pid), engine);
  } catch {
    return false;
  }
}

export function writeRunReport(runtime: string, run: RunRecord, tasks: TaskRecord[]): string {
  const path = resolve(runtime, "reports", `${run.id}.md`);
  mkdirSync(resolve(runtime, "reports"), { recursive: true });
  const lines = [`# Tomia run ${run.id}`, "", `- status: ${run.status}`, `- integration branch: ${run.integration_branch}`,
    `- cost: $${run.spend.usd.toFixed(4)}`, `- tokens: ${run.spend.input_tokens + run.spend.output_tokens}`, "", "## Tasks", ""];
  for (const task of tasks) {
    lines.push(`### ${task.brief_id ?? task.id}: ${task.brief.title}`, `- status: ${task.status}`, `- stage: ${task.stage}`, `- cost: $${task.spend.usd.toFixed(4)}`, `- head: ${task.head_commit || "none"}`);
    if (task.error) lines.push(`- reason: ${task.error}`);
    if (task.unsolved.length) lines.push(`- unsolved findings: ${task.unsolved.map((finding) => `${finding.file}:${finding.line} ${finding.title}`).join("; ")}`);
    lines.push("");
  }
  lines.push("## Unstable tests", "");
  const unstable = tasks.flatMap((task) => task.unstable_tests.map((check) => `${task.id}: ${check}`));
  lines.push(...(unstable.length ? unstable.map((item) => `- ${item}`) : ["- none"]), "", "## Notable minor findings", "");
  for (const task of tasks) for (const finding of task.findings.filter((item) => !["blocker", "major"].includes(item.severity))) lines.push(`- ${task.id} ${finding.file}:${finding.line} [${finding.severity}] ${finding.title}`);
  writeFileSync(path, redact(lines.join("\n")), { mode: 0o600 });
  return path;
}

export function defaultRole(engine: string): ProjectConfig["pipeline"]["roles"][string] {
  return { engine: engine as ProjectConfig["pipeline"]["roles"][string]["engine"], session: "persistent", access: "write", sandbox: "L1" };
}

export function stageOf(pipeline: ProjectConfig["pipeline"], task: TaskRecord): StageSpec {
  return pipeline.stages.find((stage) => stage.id === task.stage) ?? (() => { throw new Error(`Unknown stage ${task.stage}`); })();
}

export function dependenciesDone(task: TaskRecord, get: (id: string) => TaskRecord | undefined): boolean {
  return task.brief.depends_on.every((id) => (get(`${task.run_id}:${id}`) ?? get(id))?.status === "DONE");
}

export function computeWaitingReasons(run: RunRecord, tasks: TaskRecord[], pipeline: PipelineSpec): Record<string, string> {
  const reasons: Record<string, string> = {};
  const active = tasks.filter((task) => task.status === "RUNNING");
  const maxWorkers = Number(process.env.TOMIA_MAX_WORKERS ?? 8);
  const lookup = (task: TaskRecord, id: string) => tasks.find((item) => item.id === `${task.run_id}:${id}`) ?? tasks.find((item) => item.id === id);
  for (const task of tasks) {
    if (task.status !== "PENDING" && task.status !== "READY") continue;
    if (run.status === "PAUSED") {
      reasons[task.id] = "运行已暂停";
      continue;
    }
    if (run.status !== "RUNNING") continue;
    const unmet = task.brief.depends_on.filter((id) => lookup(task, id)?.status !== "DONE");
    if (unmet.length) {
      reasons[task.id] = `等待依赖 ${unmet.join("、")}`;
      continue;
    }
    const overlaps = active.filter((other) => other.id !== task.id && tasksOverlap(task, other));
    if (overlaps.length) {
      reasons[task.id] = `等待路径锁（与 ${overlaps.map((other) => other.brief_id ?? other.brief.id).join("、")} 重叠）`;
      continue;
    }
    if (active.length >= maxWorkers) {
      reasons[task.id] = `达到全局并发上限 (${maxWorkers})`;
      continue;
    }
    if (engineAtCapacity(tasks, task, pipeline)) {
      const role = pipeline.roles[stageOf(pipeline, task).role ?? ""];
      reasons[task.id] = `达到引擎并发上限 (${role?.engine ?? "unknown"})`;
      continue;
    }
    reasons[task.id] = "等待调度";
  }
  return reasons;
}

export function tasksOverlap(left: TaskRecord, right: TaskRecord): boolean {
  return pathsOverlap(left.brief.scope.paths, right.brief.scope.paths);
}

export function engineAtCapacity(tasks: TaskRecord[], task: TaskRecord, pipeline: ProjectConfig["pipeline"]): boolean {
  const role = pipeline.roles[stageOf(pipeline, task).role ?? ""];
  if (!role) return false;
  const max = Number(process.env.TOMIA_MAX_WORKERS_PER_ENGINE ?? 4);
  return tasks.filter((item) => item.status === "RUNNING").filter((item) => pipeline.roles[stageOf(pipeline, item).role ?? ""]?.engine === role.engine).length >= max;
}
