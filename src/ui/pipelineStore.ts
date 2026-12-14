import type { ApprovalRecord, EventRecord, PipelineSpec, RoleSpec, RunRecord, TaskBrief, TaskRecord, WorkerRecord } from "../types";
import { rpc } from "./api";
import type { AppRoute, WorkbenchRoute } from "./router";
import type {
  PipelineConfigPayload, PipelineStatusPayload, PipelineTasksPayload, RunDetailPayload, RunDiffPayload, RunMergeResult,
  TaskDetailPayload, WorkerQueueMessage, WorkbenchState,
} from "./storeTypes";

export interface PipelineStoreHost {
  getState(): WorkbenchState;
  setState(patch: Partial<WorkbenchState>): void;
  selectThread(threadId: string): Promise<void>;
  refreshThreadsList(): Promise<void>;
  syncUrl(route: AppRoute, mode?: "push" | "replace"): void;
}

function mergeById<T extends { id: string }>(current: T[], incoming: T[]): T[] {
  const next = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) next.set(item.id, item);
  return [...next.values()];
}

export class PipelineStoreController {
  private refreshTimer?: ReturnType<typeof globalThis.setTimeout>;
  private needsRunDetail = false;
  private needsRunDiff = false;
  private needsTaskDetail = false;
  private needsControlSummary = false;

  constructor(private readonly host: PipelineStoreHost) {}

  openPipelineNew(): void {
    const route: WorkbenchRoute = { view: "workbench", kind: "pipeline_new" };
    this.host.setState({ route, lastWorkbenchRoute: route, activeKind: "pipeline_new", activeThreadId: null, activeRunId: null, activeTaskId: null, error: undefined });
    this.host.syncUrl(route, "push");
    void this.loadPipelineLaunchData();
  }

  async selectRun(runId: string): Promise<void> {
    const route: WorkbenchRoute = { view: "workbench", kind: "run", runId };
    this.host.setState({ route, lastWorkbenchRoute: route, activeKind: "run", activeThreadId: null, activeRunId: runId, activeTaskId: null, error: undefined });
    this.host.syncUrl(route, "push");
    await Promise.all([this.loadRunDetail(runId), this.loadRunDiff(runId)]);
  }

  async selectTask(taskId: string, runId?: string): Promise<void> {
    const route: WorkbenchRoute = { view: "workbench", kind: "task", taskId, ...(runId ? { runId } : {}) };
    const resolvedRunId = runId ?? this.host.getState().tasks.find((task) => task.id === taskId)?.run_id ?? null;
    this.host.setState({ route, lastWorkbenchRoute: route, activeKind: "task", activeThreadId: null, activeRunId: resolvedRunId, activeTaskId: taskId, error: undefined });
    this.host.syncUrl(route, "push");
    await this.loadTaskDetail(taskId);
  }

  async returnToRunFromTask(): Promise<void> {
    const runId = this.host.getState().activeRunId;
    if (runId) await this.selectRun(runId);
    else this.openPipelineNew();
  }

  async loadPipelineLaunchData(): Promise<void> {
    const [status, tasks, config] = await Promise.all([
      rpc<PipelineStatusPayload>("pipeline.status"),
      rpc<PipelineTasksPayload>("pipeline.tasks.list"),
      rpc<PipelineConfigPayload>("pipeline.config.get"),
    ]);
    this.host.setState({ pipelineStatus: status, pipelineInitialized: status.initialized, pipelineTasks: tasks, pipelineConfig: config });
  }

  async initPipeline(): Promise<{ created: string[]; pipeline: PipelineSpec }> {
    const result = await rpc<{ created: string[]; pipeline: PipelineSpec }>("pipeline.init");
    await this.loadPipelineLaunchData();
    return result;
  }

  async loadPipelineConfig(): Promise<void> {
    const config = await rpc<PipelineConfigPayload>("pipeline.config.get");
    this.host.setState({ pipelineConfig: config, pipelineInitialized: config.initialized });
  }

  async savePipelineConfig(pipeline: PipelineSpec): Promise<PipelineSpec> {
    const result = await rpc<{ pipeline: PipelineSpec }>("pipeline.config.save", { pipeline });
    await this.loadPipelineConfig();
    return result.pipeline;
  }

  async loadPipelineTasks(): Promise<void> {
    const tasks = await rpc<PipelineTasksPayload>("pipeline.tasks.list");
    this.host.setState({ pipelineTasks: tasks });
  }

  async savePipelineTasks(tasks: TaskBrief[], replaceAll = false): Promise<TaskBrief[]> {
    const result = await rpc<{ files: string[]; tasks: TaskBrief[] }>("pipeline.tasks.save", { tasks, replace_all: replaceAll });
    await this.loadPipelineTasks();
    return result.tasks;
  }

  async deletePipelineTask(id: string): Promise<void> {
    await rpc("pipeline.tasks.delete", { id });
    await this.loadPipelineTasks();
  }

  async planRequirement(requirement: string, roleOverride?: Partial<RoleSpec>): Promise<TaskBrief[]> {
    this.host.setState({ planningActive: true, error: undefined });
    try {
      const result = await rpc<{ tasks: TaskBrief[] }>("pipeline.plan", { requirement, ...(roleOverride ? { role_override: roleOverride } : {}) });
      this.host.setState({ plannedDraftTasks: result.tasks });
      return result.tasks;
    } finally {
      this.host.setState({ planningActive: false });
    }
  }

  async cancelPlan(): Promise<void> {
    await rpc("pipeline.plan.cancel");
    this.host.setState({ planningActive: false });
  }

  setPlannedDraftTasks(tasks: TaskBrief[] | null): void {
    this.host.setState({ plannedDraftTasks: tasks });
  }

  async createRun(input: { tasks: TaskBrief[]; save_to_disk?: boolean; integration_branch?: string }): Promise<RunRecord> {
    const run = await rpc<RunRecord>("run.create", input as unknown as Record<string, unknown>);
    this.host.setState({ runs: [run, ...this.host.getState().runs.filter((item) => item.id !== run.id)] });
    await this.selectRun(run.id);
    return run;
  }

  async loadRunDetail(runId: string): Promise<void> {
    const detail = await rpc<RunDetailPayload>("run.detail", { run_id: runId });
    const state = this.host.getState();
    const workerIds = new Set(detail.workers.map((worker) => worker.id));
    const approvals = [
      ...state.approvals.filter((approval) => approval.run_id !== runId && !workerIds.has(approval.worker_id)),
      ...detail.approvals,
    ];
    this.host.setState({
      runDetail: detail,
      runs: mergeById(state.runs, [detail.run]),
      tasks: mergeById(state.tasks, detail.tasks),
      workers: mergeById(state.workers, detail.workers),
      approvals,
    });
  }

  async loadRunDiff(runId: string, file?: string): Promise<void> {
    const diff = await rpc<RunDiffPayload>("run.diff", { run_id: runId, ...(file ? { file } : {}) });
    this.host.setState({ runDiff: diff, runDiffSelectedFile: file ?? null });
  }

  async loadRunReport(runId: string): Promise<void> {
    const report = await rpc<{ path: string; markdown: string }>("run.report.get", { run_id: runId });
    const runDetail = this.host.getState().runDetail;
    this.host.setState({
      runReport: { runId, path: report.path, markdown: report.markdown },
      ...(runDetail?.run.id === runId ? { runDetail: { ...runDetail, report_markdown: report.markdown } } : {}),
    });
  }

  async mergeRun(runId: string, mode: "auto" | "ff-only" = "auto"): Promise<RunMergeResult> {
    const result = await rpc<RunMergeResult>("run.merge", { run_id: runId, mode });
    const [status] = await Promise.all([rpc<PipelineStatusPayload>("pipeline.status"), this.loadRunDetail(runId)]);
    this.host.setState({ pipelineStatus: status, pipelineInitialized: status.initialized });
    return result;
  }

  async loadTaskDetail(taskId: string): Promise<void> {
    const detail = await rpc<TaskDetailPayload>("task.detail", { task_id: taskId });
    const state = this.host.getState();
    this.host.setState({
      taskDetail: detail,
      itemsByThread: { ...state.itemsByThread, [detail.stream_key]: detail.items },
      tasks: mergeById(state.tasks, [detail.task]),
      workers: mergeById(state.workers, detail.workers),
    });
  }

  async loadMoreTaskDiff(uri: string, offset: number): Promise<void> {
    const result = await rpc<string | { text: string }>("artifact.get", { uri, offset, limit: 2000 });
    const text = typeof result === "string" ? result : result.text;
    const detail = this.host.getState().taskDetail;
    if (!detail) return;
    const lineCount = text ? text.split("\n").length : 0;
    const separator = detail.diff && text && !detail.diff.endsWith("\n") ? "\n" : "";
    const loadedLines = (detail.diff ? detail.diff.split("\n").length : 0) + lineCount;
    const truncated = detail.diff_total_lines !== undefined ? loadedLines < detail.diff_total_lines : lineCount >= 2000;
    this.host.setState({ taskDetail: { ...detail, diff: detail.diff + separator + text, diff_truncated: truncated } });
  }

  async sendWorkerMessage(workerId: string, message: string, delivery: "queue" | "steer" | "interrupt"): Promise<string> {
    const result = await rpc<{ message_id: string }>("worker.send", { worker_id: workerId, message, delivery });
    return result.message_id;
  }

  async interruptWorker(workerId: string): Promise<void> {
    await rpc("worker.interrupt", { worker_id: workerId });
  }

  async listWorkerQueue(workerId: string): Promise<WorkerQueueMessage[]> {
    return rpc<WorkerQueueMessage[]>("queue.list", { worker_id: workerId });
  }

  async resolveUncertainMessage(messageId: string, action: "retry" | "drop"): Promise<void> {
    await rpc("queue.resolve", { message_id: messageId, action });
  }

  async handoffTaskToThread(taskId: string): Promise<void> {
    const result = await rpc<{ thread: { id: string } }>("task.handoff_thread", { task_id: taskId });
    await this.host.refreshThreadsList();
    await this.host.selectThread(result.thread.id);
  }

  async runAction(action: "pause" | "resume" | "cancel", runId: string): Promise<void> {
    await rpc(`run.${action}`, { run_id: runId });
    const runs = await rpc<RunRecord[]>("run.list");
    this.host.setState({ runs });
    if (this.host.getState().activeRunId === runId) await this.loadRunDetail(runId);
  }

  async taskAction(action: "retry" | "skip", taskId: string): Promise<void> {
    await rpc(`task.${action}`, { task_id: taskId });
    const state = this.host.getState();
    const tasks = await rpc<TaskRecord[]>("task.list");
    this.host.setState({ tasks });
    if (state.activeTaskId === taskId) await this.loadTaskDetail(taskId);
    if (state.activeKind === "run" && state.activeRunId) await this.loadRunDetail(state.activeRunId);
  }

  scheduleEventRefresh(event: EventRecord): void {
    const state = this.host.getState();
    const approvalEvent = event.type.startsWith("approval.");
    const workerEvent = event.type.startsWith("worker.");
    if (state.activeKind === "run" && state.activeRunId && (event.run_id === state.activeRunId || approvalEvent)) {
      this.needsRunDetail = true;
      if (event.type === "task.done" || event.type === "run.finished") this.needsRunDiff = true;
    }
    if (state.activeKind === "task" && state.activeTaskId && (event.task_id === state.activeTaskId || approvalEvent || workerEvent)) {
      this.needsTaskDetail = true;
    }
    this.needsControlSummary = true;
    if (this.refreshTimer !== undefined) return;
    this.refreshTimer = globalThis.setTimeout(() => {
      this.refreshTimer = undefined;
      void this.flushEventRefresh();
    }, 200);
  }

  private async flushEventRefresh(): Promise<void> {
    const runDetailNeeded = this.needsRunDetail;
    const runDiffNeeded = this.needsRunDiff;
    const taskDetailNeeded = this.needsTaskDetail;
    const summaryNeeded = this.needsControlSummary;
    this.needsRunDetail = false;
    this.needsRunDiff = false;
    this.needsTaskDetail = false;
    this.needsControlSummary = false;
    try {
      if (summaryNeeded) {
        const [runs, tasks, approvals, workers] = await Promise.all([
          rpc<RunRecord[]>("run.list"),
          rpc<TaskRecord[]>("task.list"),
          rpc<ApprovalRecord[]>("approval.list"),
          rpc<WorkerRecord[]>("worker.list"),
        ]);
        this.host.setState({ runs, tasks, approvals, workers });
      }
      const state = this.host.getState();
      const refreshes: Promise<void>[] = [];
      if (runDetailNeeded && state.activeRunId) {
        refreshes.push(this.loadRunDetail(state.activeRunId));
        if (runDiffNeeded) refreshes.push(this.loadRunDiff(state.activeRunId));
      }
      if (taskDetailNeeded && state.activeTaskId) refreshes.push(this.loadTaskDetail(state.activeTaskId));
      await Promise.all(refreshes);
    } catch (error) {
      console.warn("pipeline event refresh failed", error);
    }
  }
}
