import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { EnvironmentSpec, PipelineSpec, PolicySpec, TaskBrief } from "./types.js";

const budgetSchema = z.object({
  max_usd: z.number().positive().optional(),
  max_tokens: z.number().positive().optional(),
  max_turns: z.number().int().positive().optional(),
  max_wall_minutes: z.number().positive().optional(),
});

export const roleSchema = z.object({
  engine: z.enum(["claude-code", "codex", "antigravity", "pi", "acp"]),
  provider_source: z.enum(["native", "magpie", "custom"]).optional(),
  provider_id: z.string().optional(),
  magpie_base_url: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  session: z.enum(["per_task", "persistent"]),
  access: z.enum(["write", "read_only"]),
  sandbox: z.enum(["L0", "L1", "L2", "L3"]),
  system_prompt: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
});

export const checkSchema = z.object({
  id: z.string().min(1),
  builtin: z.enum(["diff_scope", "protected_paths", "test_count_regression"]).optional(),
  run: z.string().optional(),
  timeout: z.string().optional(),
  flaky_retries: z.number().int().nonnegative().optional(),
}).refine((check) => Boolean(check.builtin || check.run), "Check needs builtin or run");

export const stageSchema = z.object({
  id: z.string().min(1),
  type: z.enum(["agent", "gate", "integrate"]),
  role: z.string().optional(),
  input: z.array(z.string()).optional(),
  output_schema: z.enum(["review_verdict", "turn_report"]).optional(),
  block_on: z.array(z.string()).optional(),
  snapshot: z.literal("commit").optional(),
  checks: z.array(checkSchema).optional(),
  strategy: z.literal("rebase_then_gate").optional(),
  max_bounces: z.number().int().nonnegative().default(0),
  convergence: z.object({ repeat_finding_limit: z.number().int().positive().optional(), non_decreasing_rounds: z.number().int().positive().optional() }).optional(),
  on: z.record(z.string(), z.string()),
});

export const pipelineSchema = z.object({
  version: z.literal(1),
  name: z.string().min(1),
  defaults: z.object({ budget: budgetSchema, escalate_to: z.enum(["lead", "human", "skip"]) }),
  roles: z.record(z.string(), roleSchema),
  stages: z.array(stageSchema).min(1),
});

export const policySchema = z.object({
  commands: z.object({ allow: z.array(z.string()), deny: z.array(z.string()) }),
  network: z.object({ allow_domains: z.array(z.string()) }),
  paths: z.object({ protected: z.array(z.string()) }),
  approval: z.object({
    unknown_command: z.enum(["allow", "deny", "escalate"]),
    escalate_chain: z.array(z.enum(["lead", "human"])),
    human_timeout: z.object({ after: z.string(), then: z.enum(["allow", "deny", "wait"]) }),
    lead_may_approve: z.array(z.string()),
  }),
});

export const environmentSchema = z.object({
  leases: z.record(z.string(), z.object({ type: z.enum(["port", "name"]), range: z.tuple([z.number(), z.number()]).optional(), template: z.string().optional() })),
  setup: z.array(z.string()),
  teardown: z.array(z.string()),
  passthrough_env: z.array(z.string()),
});

export const taskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  acceptance: z.array(z.string()).min(1),
  scope: z.object({ paths: z.array(z.string()).min(1), allow_test_removal: z.boolean().optional() }),
  non_goals: z.array(z.string()),
  depends_on: z.array(z.string()),
  priority: z.number().optional(),
});

export const defaultPipeline: PipelineSpec = {
  version: 1,
  name: "standard-dev",
  defaults: { budget: { max_usd: 5, max_turns: 40, max_wall_minutes: 60 }, escalate_to: "human" },
  roles: {
    coder: { engine: "claude-code", session: "per_task", access: "write", sandbox: "L1" },
    reviewer: { engine: "codex", effort: "high", session: "per_task", access: "read_only", sandbox: "L1" },
  },
  stages: [
    { id: "implement", type: "agent", role: "coder", max_bounces: 0, on: { done: "gate", blocked: "escalate", needs_input: "escalate" } },
    {
      id: "gate", type: "gate", snapshot: "commit", max_bounces: 6,
      checks: [
        { id: "scope", builtin: "diff_scope" },
        { id: "protect", builtin: "protected_paths" },
        { id: "build", run: "npm run build", timeout: "10m" },
        { id: "test", run: "npm test", timeout: "10m", flaky_retries: 1 },
        { id: "test_count", builtin: "test_count_regression" },
      ],
      on: { pass: "review", fail: "implement" },
    },
    {
      id: "review", type: "agent", role: "reviewer", output_schema: "review_verdict", block_on: ["blocker", "major"],
      max_bounces: 3, convergence: { repeat_finding_limit: 2, non_decreasing_rounds: 2 },
      on: { approve: "integrate", request_changes: "implement" },
    },
    { id: "integrate", type: "integrate", strategy: "rebase_then_gate", max_bounces: 2, on: { merged: "done", conflict: "implement", gate_fail: "implement" } },
  ],
};

export const defaultPolicy: PolicySpec = {
  commands: { allow: ["git status", "git diff *", "git add *", "git commit *", "npm test *", "npm run *", "pnpm *", "node *"], deny: ["git push *", "sudo *", "rm -rf /*", "curl * | sh *"] },
  network: { allow_domains: ["registry.npmjs.org"] },
  paths: { protected: [".tomia/**", ".github/**", "package.json", "package-lock.json"] },
  approval: { unknown_command: "escalate", escalate_chain: ["lead", "human"], human_timeout: { after: "30m", then: "deny" }, lead_may_approve: ["unknown_command"] },
};

export const defaultEnvironment: EnvironmentSpec = {
  leases: {}, setup: [], teardown: [], passthrough_env: ["PATH", "HOME", "SHELL", "LANG", "NODE_ENV"],
};

function readYaml(path: string): unknown {
  if (!existsSync(path)) return undefined;
  return parse(readFileSync(path, "utf8"));
}

export function validatePipelineSpec(raw: unknown): PipelineSpec {
  const pipeline = pipelineSchema.parse(raw);
  const first = pipeline.stages[0];
  if (!first) throw new Error("Pipeline needs a stage");
  const ids = new Set(pipeline.stages.map((stage) => stage.id));
  for (const stage of pipeline.stages) {
    if (stage.type === "agent" && (!stage.role || !pipeline.roles[stage.role])) throw new Error(`Stage ${stage.id} needs an existing role`);
    for (const target of Object.values(stage.on)) if (!["done", "escalate", "blocked"].includes(target) && !ids.has(target)) throw new Error(`Stage ${stage.id} routes to unknown stage ${target}`);
  }
  for (const route of Object.values(first.on)) if (!["done", "escalate", "blocked"].includes(route) && !ids.has(route)) throw new Error(`First stage cannot route outside pipeline: ${route}`);
  return pipeline;
}

export function loadConfig(root: string): { pipeline: PipelineSpec; policy: PolicySpec; environment: EnvironmentSpec } {
  const pipelinePath = resolve(root, ".tomia/pipeline.yaml");
  if (!existsSync(pipelinePath)) throw new Error(`Pipeline config not found: ${pipelinePath}`);
  const pipeline = validatePipelineSpec(readYaml(pipelinePath) ?? {});
  const policy = policySchema.parse(readYaml(resolve(root, ".tomia/policy.yaml")) ?? defaultPolicy);
  const environment = environmentSchema.parse(readYaml(resolve(root, ".tomia/env.yaml")) ?? defaultEnvironment);
  return { pipeline, policy, environment };
}

export function loadDefaultConfig(policyPath?: string): { pipeline: PipelineSpec; policy: PolicySpec; environment: EnvironmentSpec; initialized: boolean } {
  return {
    pipeline: structuredClone(defaultPipeline),
    policy: policySchema.parse((policyPath ? readYaml(policyPath) : undefined) ?? defaultPolicy),
    environment: structuredClone(defaultEnvironment),
    initialized: false,
  };
}

export function loadConfigOrDefault(root: string): { pipeline: PipelineSpec; policy: PolicySpec; environment: EnvironmentSpec; initialized: boolean } {
  if (existsSync(resolve(root, ".tomia/pipeline.yaml"))) return { ...loadConfig(root), initialized: true };
  return {
    pipeline: structuredClone(defaultPipeline),
    policy: policySchema.parse(readYaml(resolve(root, ".tomia/policy.yaml")) ?? defaultPolicy),
    environment: environmentSchema.parse(readYaml(resolve(root, ".tomia/env.yaml")) ?? defaultEnvironment),
    initialized: false,
  };
}

export function loadTasks(root: string, directory = resolve(root, ".tomia/tasks")): TaskBrief[] {
  if (!existsSync(directory)) throw new Error(`Task directory not found: ${directory}`);
  const tasks: TaskBrief[] = [];
  for (const name of readFileNames(directory)) {
    if (!name.endsWith(".yaml") && !name.endsWith(".yml")) continue;
    tasks.push(taskSchema.parse(readYaml(resolve(directory, name))));
  }
  validateTasks(tasks);
  return tasks.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.id.localeCompare(b.id));
}

function readFileNames(directory: string): string[] {
  return readdirSync(directory);
}

export function parseTaskList(value: unknown): TaskBrief[] {
  const parsed = z.object({ tasks: z.array(taskSchema) }).parse(value);
  validateTasks(parsed.tasks);
  return parsed.tasks;
}

export function validateTasks(tasks: TaskBrief[]): void {
  const ids = new Set<string>();
  for (const task of tasks) {
    if (ids.has(task.id)) throw new Error(`Duplicate task: ${task.id}`);
    ids.add(task.id);
  }
  for (const task of tasks) for (const dep of task.depends_on) if (!ids.has(dep)) throw new Error(`Task ${task.id} has unknown dependency ${dep}`);
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error(`Task dependency cycle at ${id}`);
    visiting.add(id);
    for (const dep of byId.get(id)?.depends_on ?? []) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of tasks) visit(task.id);
}

export function parseDuration(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value);
  if (!match) throw new Error(`Invalid duration: ${value}`);
  const amount = Number(match[1]);
  const unit = match[2];
  return amount * (unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000);
}
