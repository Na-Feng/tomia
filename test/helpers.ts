import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { stringify } from "yaml";
import { runCommand } from "../src/git.js";
import { Database } from "../src/db.js";
import { Logger } from "../src/log.js";
import { loadConfig } from "../src/config.js";
import { Orchestrator } from "../src/orchestrator.js";
import { createAdapters } from "../src/adapters/registry.js";

export const testRoot = resolve(process.cwd(), ".tmp", process.pid.toString(36).slice(-4).padStart(4, "0"));

process.env.GIT_CEILING_DIRECTORIES = testRoot;

export async function makeRepo(name: string): Promise<string> {
  const root = resolve(testRoot, `${name}-${randomUUID().slice(0, 8)}`);
  mkdirSync(root, { recursive: true });
  await gitInit(root);
  return root;
}

export async function gitInit(root: string): Promise<void> {
  await runCommand("git", ["init", "-q", "-b", "main"], root);
  await runCommand("git", ["config", "user.email", "test@localhost"], root);
  await runCommand("git", ["config", "user.name", "Test"], root);
  await runCommand("git", ["config", "core.autocrlf", "false"], root);
  writeFileSync(resolve(root, ".tomia-placeholder"), "x\n");
  await runCommand("git", ["add", "."], root);
  await runCommand("git", ["commit", "-qm", "init"], root);
  rmSync(resolve(root, ".tomia-placeholder"));
  await runCommand("git", ["add", "-A"], root);
  await runCommand("git", ["commit", "-qm", "remove placeholder"], root);
}

export function writePipeline(root: string): void {
  mkdirSync(resolve(root, ".tomia/tasks"), { recursive: true });
  writeFileSync(resolve(root, ".tomia/pipeline.yaml"), `version: 1
name: test-dev
defaults:
  budget: { max_usd: 1, max_turns: 10, max_wall_minutes: 5 }
  escalate_to: human
roles:
  coder:
    engine: claude-code
    session: per_task
    access: write
    sandbox: L0
  reviewer:
    engine: codex
    session: per_task
    access: read_only
    sandbox: L0
  lead:
    engine: codex
    session: persistent
    access: read_only
    sandbox: L0
stages:
  - id: implement
    type: agent
    role: coder
    max_bounces: 0
    on: { done: gate, blocked: escalate, needs_input: escalate }
  - id: gate
    type: gate
    checks:
      - { id: scope, builtin: diff_scope }
      - { id: protect, builtin: protected_paths }
      - { id: count, builtin: test_count_regression }
    on: { pass: review, fail: implement }
    max_bounces: 3
  - id: review
    type: agent
    role: reviewer
    output_schema: review_verdict
    block_on: [blocker, major]
    on: { approve: integrate, request_changes: implement }
    max_bounces: 2
    convergence: { repeat_finding_limit: 2 }
  - id: integrate
    type: integrate
    on: { merged: done, conflict: implement, gate_fail: implement }
    max_bounces: 1
`);
  writeFileSync(resolve(root, ".tomia/policy.yaml"), `commands:
  allow: ["git *", "sh *"]
  deny: ["git push *"]
network:
  allow_domains: []
paths:
  protected: [".tomia/**"]
approval:
  unknown_command: deny
  escalate_chain: [human]
  human_timeout: { after: 1s, then: deny }
  lead_may_approve: []
`);
  writeFileSync(resolve(root, ".tomia/env.yaml"), `leases: {}
setup: []
teardown: []
passthrough_env: ["PATH", "HOME", "SHELL", "LANG", "NODE_ENV"]
`);
  writeFileSync(resolve(root, ".tomia/tasks/T-1.yaml"), stringify({
    id: "T-1", title: "Add hello", goal: "Create hello file", acceptance: ["src/hello.ts exists"],
    scope: { paths: ["src/**"] }, non_goals: [], depends_on: [], priority: 1,
  }));
  writeFileSync(resolve(root, ".tomia/.gitignore"), "runtime/\n");
}

export async function commitConfig(root: string, message = "tomia config"): Promise<void> {
  await runCommand("git", ["add", "-A"], root);
  await runCommand("git", ["commit", "-qm", message], root);
}

export function makeOrchestrator(root: string): { orchestrator: Orchestrator; db: Database } {
  const paths = {
    project: root, config: resolve(root, ".tomia"), runtime: resolve(root, ".tomia/runtime"),
    state: resolve(root, ".tomia/runtime/state.db"), artifacts: resolve(root, ".tomia/runtime/artifacts"),
    worktrees: resolve(root, ".tomia/runtime/worktrees"), logs: resolve(root, ".tomia/runtime/logs"),
    socket: resolve(root, ".tomia/runtime/tomiad.sock"),
  };
  mkdirSync(paths.runtime, { recursive: true });
  mkdirSync(paths.artifacts, { recursive: true });
  mkdirSync(paths.worktrees, { recursive: true });
  mkdirSync(paths.logs, { recursive: true });
  const db = new Database(paths.state);
  const log = new Logger(paths.logs);
  const orchestrator = new Orchestrator({ paths, db, log, config: loadConfig(root), adapters: createAdapters() });
  return { orchestrator, db };
}

export async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

export async function cleanup(): Promise<void> {
  rmSync(testRoot, { recursive: true, force: true });
}
