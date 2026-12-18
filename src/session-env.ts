import { homedir } from "node:os";
import { resolve } from "node:path";
import type { EngineName, EnvironmentSpec, WorkerRecord } from "./types.js";

export const CONTROL_ENV_KEYS = [
  "TOMIA_DATA_DIR",
  "TOMIA_DESKTOP_MODE",
  "TOMIA_READY_STDOUT",
  "TOMIA_SESSION_TOKEN",
  "TOMIA_WEB_HOST",
  "TOMIA_WEB_PORT",
  "TOMIA_WEB_ALLOWED_HOSTS",
  "TOMIA_WEB_TOKEN",
  "TOMIA_WEB_ALLOW_QUERY_TOKEN",
  "TOMIA_WEB_SESSION_TTL_SECONDS",
  "TOMIA_IDLE_RELEASE_MS",
  "TOMIA_STALL_MS",
  "TOMIA_STALL_KILL_MS",
  "TOMIA_DISABLE_STARTUP_WARMUP",
  "ELECTRON_RUN_AS_NODE",
] as const;

const CONTROL_ENV_KEY_SET = new Set<string>(CONTROL_ENV_KEYS);
const ENGINE_PROVIDER_ENV_RE = /^(ANTHROPIC_|OPENAI_|CODEX_|PI_)/;

export function buildWorkerEnvironment(options: {
  environment: EnvironmentSpec;
  runtime: string;
  homes: { claude: string; codex: string; pi: string };
  projectRoot: string;
  taskId: string;
  worker?: WorkerRecord;
  engine?: EngineName;
  hostHome?: string;
  baseEnv?: NodeJS.ProcessEnv;
}): Record<string, string> {
  const sourceEnv = options.baseEnv ?? process.env;
  const engine = options.engine ?? options.worker?.engine;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== "string" || !value) continue;
    if (CONTROL_ENV_KEY_SET.has(key)) continue;
    if (engine === "antigravity" && ENGINE_PROVIDER_ENV_RE.test(key)) continue;
    env[key] = value;
  }
  env.HOME = options.hostHome ?? sourceEnv.HOME ?? homedir();
  if (engine !== "antigravity") {
    env.CLAUDE_CONFIG_DIR = options.homes.claude;
    env.CODEX_HOME = options.homes.codex;
    env.TOMIA_AGENT_DIR = options.homes.pi;
    env.TOMIA_SESSION_DIR = resolve(options.runtime, "pi-sessions");
  }
  env.TOMIA_PROJECT = options.projectRoot;
  env.TOMIA_TASK_ID = options.taskId;
  env.TOMIA_WORKER_ID = options.worker?.id ?? "";
  env.NO_COLOR = "1";
  return { ...env, ...(options.worker?.leases ?? {}) };
}
