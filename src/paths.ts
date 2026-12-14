import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { socketAddress } from "./platform.js";

export interface RuntimePaths {
  project: string;
  config: string;
  runtime: string;
  state: string;
  artifacts: string;
  worktrees: string;
  logs: string;
  socket: string;
}

export function runtimePaths(project = process.cwd(), dataDirOverride?: string): RuntimePaths {
  const root = resolve(project);
  const dataDir = (dataDirOverride ?? process.env.TOMIA_DATA_DIR)?.trim();
  const runtime = dataDir ? resolve(dataDir) : resolve(root, ".tomia/runtime");
  const socket = socketAddress(runtime);
  if (!existsSync(runtime)) return { project: root, config: resolve(root, ".tomia"), runtime, state: resolve(runtime, "state.db"), artifacts: resolve(runtime, "artifacts"), worktrees: resolve(runtime, "worktrees"), logs: resolve(runtime, "logs"), socket };
  if (!dataDir) {
    const ignore = resolve(root, ".tomia/.gitignore");
    if (!existsSync(ignore)) writeFileSync(ignore, "runtime/\n", { mode: 0o600 });
    else if (!readFileSync(ignore, "utf8").split("\n").map((line) => line.trim()).includes("runtime/")) writeFileSync(ignore, `${readFileSync(ignore, "utf8").trimEnd()}\nruntime/\n`, { mode: 0o600 });
  }
  const paths: RuntimePaths = {
    project: root,
    config: resolve(root, ".tomia"),
    runtime,
    state: resolve(runtime, "state.db"),
    artifacts: resolve(runtime, "artifacts"),
    worktrees: resolve(runtime, "worktrees"),
    logs: resolve(runtime, "logs"),
    socket,
  };
  for (const key of ["artifacts", "worktrees", "logs"] as const) mkdirSync(paths[key], { recursive: true, mode: 0o700 });
  return paths;
}
