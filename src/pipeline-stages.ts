import type { ArtifactStore } from "./artifacts.js";
import { git } from "./git.js";
import { runGate } from "./gates.js";
import { integrateBranch } from "./integrate.js";
import { errorMessage } from "./log.js";
import type { RuntimePaths } from "./paths.js";
import type { PipelineEventRecorder } from "./pipeline-events.js";
import { blockingFindings, hasConverged, parseReview, shouldApprove } from "./review.js";
import { bounceLimitReached, parseJsonObject, roundOf } from "./task-utils.js";
import type { ProjectConfig, RunRecord, StageSpec, TaskRecord } from "./types.js";

export interface PipelineCompletedTurn {
  text: string;
  structured?: unknown;
}

export interface PipelineStageExecutorOptions {
  paths: RuntimePaths;
  artifacts: ArtifactStore;
  recorder: PipelineEventRecorder;
  getConfig(): ProjectConfig;
  requireRun(id: string): RunRecord;
  workerEnvironment(task: TaskRecord): Record<string, string>;
  route(task: TaskRecord, stage: StageSpec, outcome: string, detail?: string): Promise<void>;
  escalate(task: TaskRecord, stage: StageSpec, reason: string): Promise<void>;
  drive(task: TaskRecord): Promise<void>;
  saveTask(task: TaskRecord, event: string, payload: Record<string, unknown>): void;
  logInfo(event: string, fields: Record<string, unknown>): void;
}

export class PipelineStageExecutor {
  private readonly integrationLocks = new Map<string, Promise<void>>();

  constructor(private readonly options: PipelineStageExecutorOptions) {}

  async finishReview(task: TaskRecord, stage: StageSpec, turn: PipelineCompletedTurn): Promise<void> {
    let verdict;
    try {
      verdict = parseReview(turn.structured ?? parseJsonObject(turn.text));
    } catch (error) {
      const key = `${stage.id}:format`;
      const attempts = (task.attempts[key] ?? 0) + 1;
      task.attempts[key] = attempts;
      if (attempts >= 2) {
        await this.options.escalate(task, stage, `Reviewer returned invalid structured output: ${errorMessage(error)}`);
        return;
      }
      task.status = "READY";
      task.last_gate_output = `Your previous review output failed schema validation: ${errorMessage(error)}. Return only the required JSON.`;
      this.options.saveTask(task, "review.format_retry", { attempt: attempts });
      await this.options.drive(task);
      return;
    }
    this.options.recorder.onReviewVerdict(task, stage, verdict);
    task.finding_history.push(verdict.findings);
    task.findings = verdict.findings;
    if (shouldApprove(verdict, stage)) {
      await this.options.route(task, stage, "approve");
      return;
    }
    if (hasConverged(verdict, task.finding_history.slice(0, -1), stage) || bounceLimitReached(task, stage)) {
      task.unsolved = blockingFindings(verdict, stage);
      await this.options.escalate(task, stage, `Review did not converge: ${verdict.summary}`);
      return;
    }
    task.last_gate_output = JSON.stringify(blockingFindings(verdict, stage), null, 2);
    await this.options.route(task, stage, "request_changes");
  }

  async executeGate(task: TaskRecord, stage: StageSpec): Promise<void> {
    const config = this.options.getConfig();
    const report = await runGate({
      root: this.options.requireRun(task.run_id).project_root, runtime: this.options.paths.runtime, task,
      base: task.base_commit, pipeline: config.pipeline, policy: config.policy,
      env: this.options.workerEnvironment(task), secrets: [],
    }, stage.checks ?? []);
    const artifact = this.options.artifacts.put("gate_report", JSON.stringify(report, null, 2), "gate", { task_id: task.id, round: roundOf(task), commit_sha: report.commit_sha });
    task.head_commit = report.commit_sha;
    task.last_gate_uri = artifact.uri;
    task.unstable_tests = report.checks.filter((check) => check.output.includes("unstable test passed")).map((check) => check.id);
    if (report.passed) {
      if (task.worktree) {
        const patch = await git(task.worktree, ["diff", task.base_commit, report.commit_sha]);
        task.last_diff_uri = this.options.artifacts.put("diff", patch, "gate", { task_id: task.id, round: roundOf(task), commit_sha: report.commit_sha }).uri;
      }
      this.options.recorder.onGateResult(task, stage, report, artifact.uri, task.last_diff_uri);
      await this.options.route(task, stage, "pass", artifact.uri);
      return;
    }
    const failed = report.checks.filter((check) => !check.passed);
    task.last_gate_output = failed.map((check) => `## ${check.id}\n${check.output}`).join("\n\n").slice(0, 8000);
    this.options.logInfo("gate.failed", { task_id: task.id, checks: failed.map((check) => check.id) });
    this.options.recorder.onGateResult(task, stage, report, artifact.uri, task.last_diff_uri);
    if (bounceLimitReached(task, stage)) {
      await this.options.escalate(task, stage, `Gate failed too many times: ${failed.map((check) => check.id).join(",")}`);
      return;
    }
    await this.options.route(task, stage, "fail", artifact.uri);
  }

  async executeIntegration(task: TaskRecord, stage: StageSpec): Promise<void> {
    const run = this.options.requireRun(task.run_id);
    const config = this.options.getConfig();
    const checks = config.pipeline.stages.flatMap((item) => item.checks ?? []);
    const previous = this.integrationLocks.get(run.id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const chain = previous.then(() => current);
    this.integrationLocks.set(run.id, chain);
    await previous;
    let result: Awaited<ReturnType<typeof integrateBranch>>;
    try {
      result = await integrateBranch(run.project_root, task.branch, run.integration_branch, async (checkout, targetCommit) => {
        const report = await runGate({
          root: run.project_root, runtime: this.options.paths.runtime, task: { ...task, worktree: checkout }, base: targetCommit,
          pipeline: config.pipeline, policy: config.policy, env: this.options.workerEnvironment(task), secrets: [],
        }, checks);
        return { passed: report.passed, output: report.checks.filter((check) => !check.passed).map((check) => `${check.id}: ${check.output}`).join("\n") || "integration gate passed" };
      });
    } finally {
      release();
      if (this.integrationLocks.get(run.id) === chain) this.integrationLocks.delete(run.id);
    }
    this.options.recorder.onIntegrationResult(
      task, stage, result.status,
      result.status === "merged" ? undefined : result.output,
      result.status === "merged" ? result.commit : undefined,
    );
    if (result.status === "merged") {
      await this.options.route(task, stage, "merged", result.commit);
    } else {
      task.last_integration_output = result.output;
      if (bounceLimitReached(task, stage)) await this.options.escalate(task, stage, `Integration failed: ${result.status}`);
      else await this.options.route(task, stage, result.status === "conflict" ? "conflict" : "gate_fail", result.output);
    }
  }
}
