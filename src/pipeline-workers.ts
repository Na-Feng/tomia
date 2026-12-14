import { randomBytes, randomUUID } from "node:crypto";
import type { Database } from "./db.js";
import { hashToken } from "./db.js";
import { commitAll, createWorktree, currentCommit, git, removeWorktree } from "./git.js";
import { LeaseManager, projectPath, runSetup } from "./isolation.js";
import type { RuntimePaths } from "./paths.js";
import { ArtifactStore } from "./artifacts.js";
import type { ProjectConfig, RunRecord, SessionRecord, TaskRecord, WorkerRecord } from "./types.js";

export interface PipelineWorkerManagerOptions {
  paths: RuntimePaths;
  db: Database;
  leases: LeaseManager;
  artifacts: ArtifactStore;
  getConfig(): ProjectConfig;
  requireRun(id: string): RunRecord;
  requireTask(id: string): TaskRecord;
  workers(runId?: string): WorkerRecord[];
  workerEnvironment(task: TaskRecord, worker?: WorkerRecord): Record<string, string>;
  saveWorker(worker: WorkerRecord, event: string, payload?: Record<string, unknown>): void;
  registerToken(workerId: string, token: string): void;
  archiveWorker(workerId: string): Promise<void>;
}

export class PipelineWorkerManager {
  private readonly worktreeLocks = new Map<string, Promise<void>>();

  constructor(private readonly options: PipelineWorkerManagerOptions) {}

  async createWorker(task: TaskRecord, roleName: string, role: ProjectConfig["pipeline"]["roles"][string]): Promise<WorkerRecord> {
    if (role.access === "write" && !task.worktree) await this.ensureWorktree(task);
    const readOnly = role.access === "read_only";
    const worktree = readOnly
      ? projectPath(this.options.paths.worktrees, `${task.run_id}/review-${task.brief_id ?? task.brief.id}-${randomBytes(3).toString("hex")}`)
      : task.worktree;
    if (readOnly) await git(this.options.requireRun(task.run_id).project_root, ["worktree", "add", "--detach", worktree, task.head_commit || task.base_commit]);
    const worker: WorkerRecord = {
      id: randomUUID(), run_id: task.run_id, task_id: task.id, role: roleName, engine: role.engine,
      ...(role.model ? { model: role.model } : {}), status: "CREATED", worktree, sandbox: role.sandbox, read_only: readOnly, compacted_count: 0, leases: {},
    };
    const env = this.options.workerEnvironment(task, worker);
    if (!readOnly) {
      worker.leases = await this.options.leases.allocate(worker.id);
      await runSetup(this.options.getConfig().environment, worktree, { ...env, ...worker.leases });
    }
    worker.status = "IDLE";
    this.options.saveWorker(worker, "worker.created", { role: roleName, engine: role.engine });
    const token = randomBytes(32).toString("hex");
    const session: SessionRecord = { id: randomUUID(), worker_id: worker.id, engine: role.engine, token_hash: hashToken(token), compacted_count: 0, tokens_used: 0 };
    this.options.db.put("session", session.id, session);
    this.options.registerToken(worker.id, token);
    return worker;
  }

  async ensureWorktree(task: TaskRecord): Promise<void> {
    const existing = this.worktreeLocks.get(task.id);
    if (existing) await existing;
    if (task.worktree) return;
    const pending = (async () => {
      const stored = this.options.requireTask(task.id);
      if (stored.worktree) { Object.assign(task, stored); return; }
      const run = this.options.requireRun(task.run_id);
      const base = await currentCommit(run.project_root);
      const slug = task.brief_id ?? task.brief.id;
      const branch = `tomia/task/${task.run_id}/${slug}`;
      const worktree = projectPath(this.options.paths.worktrees, `${task.run_id}/${slug}`);
      await createWorktree(run.project_root, worktree, branch, base);
      task.base_commit = base;
      task.branch = branch;
      task.worktree = worktree;
      task.started_at = new Date().toISOString();
      this.options.db.put("task", task.id, task);
    })().finally(() => this.worktreeLocks.delete(task.id));
    this.worktreeLocks.set(task.id, pending);
    await pending;
  }

  async cleanupTask(task: TaskRecord): Promise<void> {
    for (const worker of this.options.workers(task.run_id).filter((item) => item.task_id === task.id)) await this.options.archiveWorker(worker.id);
    if (task.worktree) {
      const dirty = await git(task.worktree, ["status", "--porcelain"]).catch(() => "");
      if (dirty) {
        const commit = await commitAll(task.worktree, `tomia archive ${task.id}`);
        this.options.artifacts.put("archive_commit", commit, "cleanup", { task_id: task.id });
      }
      await removeWorktree(this.options.paths.project, task.worktree);
    }
  }
}
