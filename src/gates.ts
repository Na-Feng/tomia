import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { CheckResult, CheckSpec, GateReport, TaskRecord } from "./types.js";
import type { PipelineSpec, PolicySpec } from "./types.js";
import { parseDuration } from "./config.js";
import { changedFiles, commitAll, git, runCommand } from "./git.js";
import { isProtected, pathAllowed, redact } from "./policy.js";
import { shellCommand } from "./platform.js";

export interface GateContext {
  root: string;
  runtime: string;
  task: TaskRecord;
  base: string;
  pipeline: PipelineSpec;
  policy: PolicySpec;
  env: Record<string, string>;
  secrets: string[];
}

export async function runGate(context: GateContext, checks: CheckSpec[]): Promise<GateReport> {
  const head = await commitAll(context.task.worktree, `tomia checkpoint ${context.task.id}`);
  const results: CheckResult[] = [];
  const files = await changedFiles(context.root, context.base, head);
  let testCount = 0;
  for (const check of checks) {
    const started = Date.now();
    let passed = true;
    let output = "";
    if (check.builtin === "diff_scope") {
      const outside = files.filter((file) => !pathAllowed(file, context.task.brief.scope.paths));
      passed = outside.length === 0;
      output = passed ? `Scope OK: ${files.length} changed files` : `Out-of-scope files:\n${outside.join("\n")}`;
    } else if (check.builtin === "protected_paths") {
      const protectedFiles = files.filter((file) => isProtected(file, context.policy));
      passed = protectedFiles.length === 0;
      output = passed ? "Protected paths unchanged" : `Protected files changed:\n${protectedFiles.join("\n")}`;
    } else if (check.builtin === "test_count_regression") {
      const before = await countTests(context.root, context.base);
      testCount = await countTests(context.root, head);
      passed = context.task.brief.scope.allow_test_removal || testCount >= before;
      output = `Test declarations: base=${before}, head=${testCount}`;
    } else if (check.run) {
      const checkout = resolve(context.runtime, "gate-checkouts", randomUUID());
      mkdirSync(checkout, { recursive: true });
      try {
        await git(context.root, ["worktree", "add", "--detach", checkout, head]);
        const retries = check.flaky_retries ?? 0;
        let result = await executeCheck(check, checkout, context.env);
        for (let retry = 0; retry < retries && result.code !== 0; retry++) {
          output += `\nRetry ${retry + 1}/${retries}`;
          result = await executeCheck(check, checkout, context.env);
          if (result.code === 0) output += " (unstable test passed on retry)";
        }
        passed = result.code === 0;
        output += result.stdout + result.stderr;
      } finally {
        await runCommand("git", ["worktree", "remove", "--force", checkout], context.root);
      }
    } else {
      throw new Error(`Gate check ${check.id} has no implementation`);
    }
    const item: CheckResult = { id: check.id, passed, output: redact(output.slice(0, 12_000), context.secrets), duration_ms: Date.now() - started };
    results.push(item);
    if (!passed) break;
  }
  return { passed: results.every((result) => result.passed), checks: results, commit_sha: head, test_count: testCount };
}

async function executeCheck(check: CheckSpec, cwd: string, env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const shell = shellCommand(check.run ?? "");
  return runCommand(shell.file, shell.args, cwd, env, parseDuration(check.timeout ?? "10m"));
}

async function countTests(root: string, ref: string): Promise<number> {
  const result = await runCommand("git", ["grep", "-h", "-E", "(^|[^A-Za-z])(test|it|describe)[[:space:]]*\\(", ref, "--", ":(glob)**/*test*", ":(glob)**/*spec*"], root);
  if (result.code !== 0 && result.code !== 1) throw new Error(`Cannot count tests at ${ref}: ${result.stderr}`);
  const js = result.stdout.split("\n").filter((line) => line.trim()).length;
  const python = await runCommand("git", ["grep", "-h", "-E", "^[[:space:]]*(async[[:space:]]+)?def[[:space:]]+test_", ref, "--", ":(glob)**/test*.py"], root);
  if (python.code !== 0 && python.code !== 1) throw new Error(`Cannot count Python tests at ${ref}: ${python.stderr}`);
  return js + python.stdout.split("\n").filter((line) => line.trim()).length;
}
