import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { defaultEnvironment, defaultPipeline, defaultPolicy, loadConfig, loadConfigOrDefault, taskSchema, validatePipelineSpec, validateTasks } from "./config.js";
import type { Database } from "./db.js";
import { currentCommit, git, isGitRepository, runCommand } from "./git.js";
import type { Logger } from "./log.js";
import type { RuntimePaths } from "./paths.js";
import type { Orchestrator } from "./orchestrator.js";
import { planRequirement } from "./planner.js";
import { assertEngineProviderSource, type ProviderStore } from "./providers.js";
import { computeWaitingReasons, taskStreamKey } from "./task-utils.js";
import type { ApprovalRecord, DiscoverySnapshot, EngineAdapter, EngineName, GateReport, PipelineSpec, RoleSpec, TaskBrief, ThreadRecord, WorkerRecord, WorkspaceFileChange } from "./types.js";

export interface PipelineServiceOptions {
  paths: RuntimePaths;
  db: Database;
  log: Logger;
  orchestrator: Orchestrator;
  adapters: Map<string, EngineAdapter>;
  providers: ProviderStore;
  getDiscovery?: () => DiscoverySnapshot | undefined;
}

export class PipelineService {
  private activePlanController?: AbortController;

  constructor(private readonly options: PipelineServiceOptions) {}

  async status(projectRoot?: string): Promise<Record<string, unknown>> {
    const root = projectRoot?.trim() ? resolve(projectRoot) : this.options.paths.project;
    const initialized = existsSync(resolve(root, ".tomia/pipeline.yaml"));
    const isGit = await isGitRepository(root);
    const branch = isGit ? await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "") : "";
    const dirty = isGit ? Boolean(await git(root, ["status", "--porcelain"]).catch(() => "")) : false;
    const taskDir = resolve(root, ".tomia/tasks");
    const taskFilesCount = existsSync(taskDir) ? readdirSync(taskDir).filter((name) => name.endsWith(".yaml") || name.endsWith(".yml")).length : 0;
    const pipeline = initialized ? loadConfig(root).pipeline : undefined;
    return { initialized, project_root: root, is_git: isGit, branch, dirty, ...(pipeline ? { pipeline } : {}), task_files_count: taskFilesCount };
  }

  async init(projectRoot?: string): Promise<{ created: string[]; pipeline: PipelineSpec }> {
    const root = projectRoot?.trim() ? resolve(projectRoot) : this.options.paths.project;
    if (root !== this.options.paths.project) throw new Error("流水线初始化仅支持当前项目目录");
    const pipeline = structuredClone(defaultPipeline);
    const discovery = this.options.getDiscovery?.();
    const installed = new Map((discovery?.engines ?? []).filter((engine) => engine.installed).map((engine) => [engine.engine, engine]));
    const preferred: EngineName[] = ["claude-code", "codex", "antigravity", "pi"];
    const available = preferred.filter((engine) => installed.has(engine));
    const coderEngine = available[0] ?? pipeline.roles.coder?.engine ?? "claude-code";
    const reviewerEngine = available.find((engine) => engine !== coderEngine) ?? coderEngine;
    const magpieOnline = discovery?.magpie.status === "online" && discovery.magpie.models.length > 0;
    const magpieModel = magpieOnline ? (discovery.magpie.models.find((model) => model.id === "group/one") ?? discovery.magpie.models[0]) : undefined;
    const configure = (name: "coder" | "reviewer", engine: EngineName): void => {
      const role = pipeline.roles[name];
      if (!role) return;
      role.engine = engine;
      delete role.provider_id;
      if (magpieOnline && magpieModel && engine !== "antigravity") {
        role.provider_source = "magpie";
        role.magpie_base_url = discovery?.magpie.base_url;
        role.model = magpieModel.id;
      } else {
        role.provider_source = "native";
        delete role.magpie_base_url;
        const discovered = installed.get(engine);
        if (discovered?.native_default_model) role.model = discovered.native_default_model;
      }
    };
    configure("coder", coderEngine);
    configure("reviewer", reviewerEngine);
    mkdirSync(resolve(root, ".tomia/tasks"), { recursive: true, mode: 0o700 });
    const files: Array<[string, string]> = [
      [".tomia/.gitignore", "runtime/\n"],
      [".tomia/pipeline.yaml", stringify(pipeline)],
      [".tomia/policy.yaml", stringify(defaultPolicy)],
      [".tomia/env.yaml", stringify(defaultEnvironment)],
    ];
    const created: string[] = [];
    for (const [relative, content] of files) {
      const path = resolve(root, relative);
      if (existsSync(path)) continue;
      writeFileSync(path, content, { mode: 0o600 });
      created.push(relative);
    }
    const reloaded = loadConfig(root);
    this.options.orchestrator.updateConfig(reloaded);
    this.options.log.info("pipeline.initialized", { project_root: root, created });
    return { created, pipeline: reloaded.pipeline };
  }

  configGet(): Record<string, unknown> {
    const loaded = loadConfigOrDefault(this.options.paths.project);
    const path = resolve(this.options.paths.project, ".tomia/pipeline.yaml");
    const rawYaml = existsSync(path) ? readFileSync(path, "utf8") : stringify(loaded.pipeline);
    return { pipeline: loaded.pipeline, policy: loaded.policy, raw_yaml: rawYaml, initialized: loaded.initialized };
  }

  configSave(pipeline: PipelineSpec): { pipeline: PipelineSpec } {
    const validated = validatePipelineSpec(pipeline);
    for (const role of Object.values(validated.roles)) {
      assertEngineProviderSource(role.engine, role.provider_source ?? "native");
      if (role.provider_source === "custom" && (!role.provider_id || !this.options.providers.getRecord(role.provider_id))) {
        throw new Error(`角色使用的自定义供应商不存在：${role.provider_id ?? "未指定"}`);
      }
    }
    mkdirSync(resolve(this.options.paths.project, ".tomia"), { recursive: true, mode: 0o700 });
    writeFileSync(resolve(this.options.paths.project, ".tomia/pipeline.yaml"), stringify(validated), { mode: 0o600 });
    const reloaded = loadConfig(this.options.paths.project);
    this.options.orchestrator.updateConfig(reloaded);
    this.options.log.info("pipeline.config.saved", { roles: Object.keys(validated.roles) });
    return { pipeline: reloaded.pipeline };
  }

  tasksList(): Record<string, unknown> {
    const directory = resolve(this.options.paths.project, ".tomia/tasks");
    if (!existsSync(directory)) return { tasks: [] };
    const tasks: Array<{ file: string; brief: TaskBrief }> = [];
    let validationError: string | undefined;
    for (const name of readdirSync(directory).sort()) {
      if (!name.endsWith(".yaml") && !name.endsWith(".yml")) continue;
      const file = `.tomia/tasks/${name}`;
      try {
        const brief = taskSchema.parse(parse(readFileSync(resolve(directory, name), "utf8")));
        tasks.push({ file, brief });
      } catch (error) {
        validationError ??= error instanceof Error ? error.message : String(error);
      }
    }
    try {
      validateTasks(tasks.map((entry) => entry.brief));
    } catch (error) {
      validationError ??= error instanceof Error ? error.message : String(error);
    }
    tasks.sort((a, b) => (a.brief.priority ?? 100) - (b.brief.priority ?? 100) || a.brief.id.localeCompare(b.brief.id));
    return { tasks, ...(validationError ? { validation_error: validationError } : {}) };
  }

  tasksSave(tasks: TaskBrief[], replaceAll = false): { files: string[]; tasks: TaskBrief[] } {
    const validated = tasks.map((task) => taskSchema.parse(task));
    for (const task of validated) if (!/^[A-Za-z0-9._-]+$/.test(task.id)) throw new Error(`任务 ID 非法：${task.id}`);
    validateTasks(validated);
    const directory = resolve(this.options.paths.project, ".tomia/tasks");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const ids = new Set(validated.map((task) => task.id));
    if (replaceAll) {
      for (const name of readdirSync(directory)) {
        if (!name.endsWith(".yaml") && !name.endsWith(".yml")) continue;
        if (!ids.has(basename(name, extname(name)))) unlinkSync(resolve(directory, name));
      }
    }
    const files: string[] = [];
    for (const task of validated) {
      const path = resolve(directory, `${task.id}.yaml`);
      writeFileSync(path, stringify(task), { mode: 0o600 });
      files.push(`.tomia/tasks/${task.id}.yaml`);
    }
    this.options.log.info("pipeline.tasks.saved", { count: validated.length, replace_all: replaceAll });
    return { files, tasks: validated };
  }

  tasksDelete(id: string): { ok: true } {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error(`任务 ID 非法：${id}`);
    const directory = resolve(this.options.paths.project, ".tomia/tasks");
    for (const extension of [".yaml", ".yml"]) {
      const path = resolve(directory, `${id}${extension}`);
      if (existsSync(path)) unlinkSync(path);
    }
    return { ok: true };
  }

  async plan(requirement: string, roleOverride?: Partial<RoleSpec>): Promise<{ tasks: TaskBrief[] }> {
    const trimmed = requirement.trim();
    if (!trimmed) throw new Error("规划需求不能为空");
    this.activePlanController?.abort();
    const controller = new AbortController();
    this.activePlanController = controller;
    try {
      const config = this.options.orchestrator.getConfig();
      const baseRole = config.pipeline.roles.planner ?? Object.values(config.pipeline.roles)[0];
      if (!baseRole) throw new Error("No configured role is available for planning");
      const effective: RoleSpec = { ...baseRole, ...(roleOverride ?? {}) };
      assertEngineProviderSource(effective.engine, effective.provider_source ?? "native");
      const adapter = this.options.adapters.get(effective.engine);
      if (!adapter) throw new Error(`Engine adapter unavailable: ${effective.engine}`);
      const tasks = await planRequirement(this.options.paths.project, config, adapter, this.options.paths, trimmed, {
        providers: this.options.providers,
        ...(roleOverride ? { roleOverride } : {}),
        signal: controller.signal,
      });
      return { tasks };
    } finally {
      if (this.activePlanController === controller) this.activePlanController = undefined;
    }
  }

  cancelPlan(): { ok: true } {
    this.activePlanController?.abort();
    this.activePlanController = undefined;
    return { ok: true };
  }

  taskDetail(taskId: string, sinceItemSeq?: number): Record<string, unknown> {
    const task = this.options.orchestrator.task(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const streamKey = taskStreamKey(task.run_id, task.id);
    const items = this.options.db.listThreadItems(streamKey, sinceItemSeq ?? 0, 2000);
    const workers = this.options.orchestrator.workers(task.run_id).filter((worker) => worker.task_id === task.id);
    const workerIds = new Set(workers.map((worker) => worker.id));
    const approvals = this.options.db.list<ApprovalRecord>("approval").filter((approval) => approval.task_id === task.id || workerIds.has(approval.worker_id));
    const artifacts = this.options.db.listArtifacts({ task_id: task.id });
    let gateReport: GateReport | undefined;
    if (task.last_gate_uri) {
      gateReport = JSON.parse(readFileSync(this.options.orchestrator.artifacts.pathFor(task.last_gate_uri), "utf8")) as GateReport;
      for (const check of gateReport.checks) {
        if (check.output.length > 32_768) {
          check.output = check.output.slice(0, 32_768);
          check.truncated = true;
        }
      }
    }
    let diff = "";
    let diffTruncated = false;
    let diffTotalLines = 0;
    if (task.last_diff_uri) {
      const raw = readFileSync(this.options.orchestrator.artifacts.pathFor(task.last_diff_uri), "utf8");
      const lines = raw.split("\n");
      diffTotalLines = lines.length;
      diffTruncated = lines.length > 4000;
      diff = lines.slice(0, 4000).join("\n");
    }
    const events = this.options.db.taskEvents(task.id, 200);
    return {
      task, stream_key: streamKey, items, workers, approvals, artifacts,
      ...(gateReport ? { gate_report: gateReport } : {}),
      diff, diff_truncated: diffTruncated, diff_total_lines: diffTotalLines, events,
    };
  }

  runDetail(runId: string): Record<string, unknown> {
    const run = this.options.orchestrator.run(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const tasks = this.options.orchestrator.tasks(run.id);
    const workers = this.options.orchestrator.workers(run.id);
    const workerIds = new Set(workers.map((worker) => worker.id));
    const approvals = this.options.orchestrator.pendingApprovals().filter((approval) => approval.run_id === run.id || workerIds.has(approval.worker_id));
    const pipeline = this.options.orchestrator.getConfig().pipeline;
    const waitingReasons = computeWaitingReasons(run, tasks, pipeline);
    const reportMarkdown = run.report_path && existsSync(run.report_path) ? readFileSync(run.report_path, "utf8") : undefined;
    return { run, pipeline, tasks, workers, approvals, waiting_reasons: waitingReasons, ...(reportMarkdown !== undefined ? { report_markdown: reportMarkdown } : {}) };
  }

  async runDiff(runId: string, file?: string): Promise<{ base_commit: string; head_commit: string; files: WorkspaceFileChange[]; diff: string }> {
    const run = this.options.orchestrator.run(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const headCommit = await git(run.project_root, ["rev-parse", run.integration_branch]);
    let baseCommit = run.base_commit || this.options.orchestrator.tasks(run.id)[0]?.base_commit || "";
    if (!baseCommit) baseCommit = await git(run.project_root, ["merge-base", "HEAD", run.integration_branch]).catch(() => headCommit);
    const range = `${baseCommit}...${run.integration_branch}`;
    const nameStatus = await git(run.project_root, ["diff", "--name-status", range]);
    const numstat = await git(run.project_root, ["diff", "--numstat", range]);
    const stats = new Map<string, { additions: number; deletions: number }>();
    for (const line of numstat.split("\n").filter(Boolean)) {
      const [additions, deletions, path] = line.split("\t");
      if (!path || path.startsWith(".tomia/runtime/")) continue;
      stats.set(path, { additions: additions === "-" ? 0 : Number(additions), deletions: deletions === "-" ? 0 : Number(deletions) });
    }
    const files: WorkspaceFileChange[] = [];
    for (const line of nameStatus.split("\n").filter(Boolean)) {
      const parts = line.split("\t");
      const status = parts[0] ?? "";
      const path = status.startsWith("R") || status.startsWith("C") ? parts[2] ?? "" : parts[1] ?? "";
      if (!path || path.startsWith(".tomia/runtime/")) continue;
      const stat = stats.get(path) ?? { additions: 0, deletions: 0 };
      files.push({ path, status: status.startsWith("A") ? "A" : status.startsWith("D") ? "D" : status.startsWith("U") ? "U" : "M", ...stat });
    }
    const args = ["diff", "--no-ext-diff", "--unified=3", range];
    if (file) args.push("--", file);
    const rawDiff = await git(run.project_root, args);
    const marker = "\n… diff truncated …\n";
    const limit = 512 * 1024;
    const diff = Buffer.byteLength(rawDiff) > limit ? rawDiff.slice(0, limit - Buffer.byteLength(marker)) + marker : rawDiff;
    return { base_commit: baseCommit, head_commit: headCommit, files, diff };
  }

  async runMerge(runId: string, mode: "auto" | "ff-only" = "auto"): Promise<Record<string, unknown>> {
    const run = this.options.orchestrator.run(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (run.status === "RUNNING") throw new Error("运行仍在进行中，请等待完成或先暂停后再合入");
    const branch = await git(run.project_root, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (branch === run.integration_branch) throw new Error("当前已位于集成分支，请先切换到目标开发分支后再合入");
    const dirty = await git(run.project_root, ["status", "--porcelain"]);
    if (dirty) return { status: "dirty", branch, message: "主工作区存在未提交改动，请先提交或暂存后再合入" };
    const ff = await runCommand("git", ["merge", "--ff-only", run.integration_branch], run.project_root);
    if (ff.code === 0) return { status: "merged", commit: await currentCommit(run.project_root), branch };
    if (mode === "ff-only") return { status: "conflict", branch, message: (ff.stderr || ff.stdout || "无法快进合并").trim() };
    const merged = await runCommand("git", ["merge", "--no-ff", "-m", `Merge pipeline ${run.id}`, run.integration_branch], run.project_root);
    if (merged.code !== 0) {
      const conflicts = await runCommand("git", ["status", "--porcelain"], run.project_root);
      await runCommand("git", ["merge", "--abort"], run.project_root);
      return { status: "conflict", branch, message: `${merged.stderr || merged.stdout}\n${conflicts.stdout}`.trim() };
    }
    return { status: "merged", commit: await currentCommit(run.project_root), branch };
  }

  async runReportGet(runId: string): Promise<{ path: string; markdown: string }> {
    const path = await this.options.orchestrator.generateReport(runId);
    return { path, markdown: readFileSync(path, "utf8") };
  }

  async handoffTaskToThread(taskId: string): Promise<{ thread: ThreadRecord }> {
    const task = this.options.orchestrator.task(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!task.worktree || !existsSync(task.worktree)) throw new Error("该任务没有可接管的隔离 Worktree");
    const existing = this.options.db.list<ThreadRecord>("thread").find((thread) => thread.pipeline_task_id === task.id && thread.status !== "ARCHIVED");
    if (existing) return { thread: existing };
    const pipeline = this.options.orchestrator.getConfig().pipeline;
    const stageRole = pipeline.stages.find((stage) => stage.id === task.stage)?.role;
    const role = (stageRole ? pipeline.roles[stageRole] : undefined) ?? pipeline.roles.coder ?? Object.values(pipeline.roles)[0];
    if (!role) throw new Error("流水线没有可用角色");
    const id = `th-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const now = new Date().toISOString();
    const worker: WorkerRecord = {
      id: `tw-${id}`, run_id: "interactive", role: "interactive", engine: role.engine,
      ...(role.model ? { model: role.model } : {}), status: "IDLE", worktree: task.worktree,
      sandbox: "L1", read_only: false, permission_mode: "ask", compacted_count: 0, leases: {},
    };
    const thread: ThreadRecord = {
      id, title: `接管 ${task.brief_id ?? task.brief.id}: ${task.brief.title}`.slice(0, 120), engine: role.engine,
      provider_source: role.provider_source ?? "native",
      ...(role.provider_id ? { provider_id: role.provider_id } : {}),
      ...(role.provider_source === "magpie" && role.magpie_base_url ? { magpie_base_url: role.magpie_base_url } : {}),
      ...(role.model ? { model: role.model } : {}), ...(role.effort ? { effort: role.effort } : {}),
      project_root: task.worktree, is_git: true, workspace_mode: "project", cwd: task.worktree,
      ...(task.branch ? { branch: task.branch } : {}), base_commit: task.base_commit,
      worker_id: worker.id, interaction_mode: "code", permission_mode: "ask", status: "IDLE",
      pipeline_run_id: task.run_id, pipeline_task_id: task.id, created_at: now, updated_at: now,
    };
    const context = [
      `你正在接管流水线任务 ${task.brief_id ?? task.brief.id} 的隔离 Worktree。`,
      `任务目标：${task.brief.goal}`,
      `允许修改范围：${task.brief.scope.paths.join("、")}`,
      task.error ? `当前阻塞/失败原因：${task.error}` : "",
      task.last_gate_output ? `最近一次门禁输出：\n${task.last_gate_output.slice(0, 3000)}` : "",
      task.last_integration_output ? `最近一次集成输出：\n${task.last_integration_output.slice(0, 3000)}` : "",
      "修复完成后，请返回任务页面并点击「重试阶段」。",
    ].filter(Boolean).join("\n\n");
    this.options.db.transaction(() => {
      this.options.db.put("worker", worker.id, worker);
      this.options.db.put("thread", thread.id, thread);
      this.options.db.append("thread.created", { thread_id: thread.id, engine: thread.engine, provider_source: thread.provider_source, project_root: thread.project_root, workspace_mode: thread.workspace_mode }, { worker_id: worker.id });
      this.options.db.appendThreadItemWithEvent(thread.id, "notice", { kind: "pipeline_handoff", message: context, task_id: task.id, run_id: task.run_id }, { worker_id: worker.id });
    });
    this.options.log.info("pipeline.task.handoff", { task_id: task.id, thread_id: thread.id });
    return { thread };
  }
}
