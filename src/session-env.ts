import { homedir } from "node:os";
import { resolve } from "node:path";
import type { EngineName, EnvironmentSpec, WorkerRecord } from "./types.js";

export function buildWorkerEnvironment(options: {
  environment: EnvironmentSpec;
  runtime: string;
  homes: { claude: string; codex: string; pi: string };
  projectRoot: string;
  taskId: string;
  worker?: WorkerRecord;
  engine?: EngineName;
  hostHome?: string;
}): Record<string, string> {
  const allowed = new Set(options.environment.passthrough_env);
  const env: Record<string, string> = {};
  const engine = options.engine ?? options.worker?.engine;
  if (engine === "antigravity") {
    for (const [key, value] of Object.entries(process.env)) {
      if (value && allowed.has(key)) env[key] = value;
    }
    env.HOME = options.hostHome ?? process.env.HOME ?? homedir();
    env.TOMIA_PROJECT = options.projectRoot;
    env.TOMIA_TASK_ID = options.taskId;
    env.TOMIA_WORKER_ID = options.worker?.id ?? "";
    env.NO_COLOR = "1";
    return { ...env, ...(options.worker?.leases ?? {}) };
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (!value) continue;
    if (allowed.has(key) || /^(ANTHROPIC_|OPENAI_|CODEX_|PI_)/.test(key)) env[key] = value;
  }
  env.HOME = resolve(options.runtime, "engine-home/home");
  env.CLAUDE_CONFIG_DIR = options.homes.claude;
  env.CODEX_HOME = options.homes.codex;
  env.TOMIA_AGENT_DIR = options.homes.pi;
  env.TOMIA_SESSION_DIR = resolve(options.runtime, "pi-sessions");
  env.TOMIA_PROJECT = options.projectRoot;
  env.TOMIA_TASK_ID = options.taskId;
  env.TOMIA_WORKER_ID = options.worker?.id ?? "";
  env.NO_COLOR = "1";
  return { ...env, ...(options.worker?.leases ?? {}) };
}
