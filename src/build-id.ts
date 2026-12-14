import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

const BUILD_FILES = ["daemon-runtime.js", "persistence/connection.js", "persistence/entity-store.js", "persistence/event-store.js", "persistence/thread-store.js", "persistence/queue-store.js", "persistence/artifact-index.js", "persistence/command-log.js", "rpc-router.js", "runtime-lifecycle.js", "recovery.js", "process-supervisor.js", "event-bus.js", "rpc-schema.js", "version.js", "update-check.js", "platform.js", "paths.js", "threads.js", "thread-utils.js", "thread-session-ops.js", "thread-queue-ops.js", "assistants.js", "assistant-schemas.js", "assistant-runtime.js", "assistant-prompts.js", "collab-utils.js", "usage-metrics.js", "thread-handoff.js", "thread-lifecycle.js", "attachments.js", "context-sources.js", "skills.js", "image-gen.js", "mcp.js", "tool-meta.js", "workspace.js", "web.js", "approvals.js", "policy-store.js", "policy-rules.js", "collab.js", "collab-prompts.js", "collab-plan-gate.js", "fusion.js", "fusion-config.js", "fusion-prompts.js", "orchestrator.js", "pipeline-events.js", "pipeline-stages.js", "pipeline-workers.js", "pipeline-service.js", "planner.js", "adapters/antigravity.js", "adapters/question-shared.js"];

export function daemonBuildId(baseDir: string = import.meta.dirname): string {
  const distDir = basename(baseDir) === "dist" ? baseDir : existsSync(resolve(baseDir, "dist", BUILD_FILES[0]!)) ? resolve(baseDir, "dist") : resolve(baseDir, "../dist");
  const hash = createHash("sha256");
  let found = false;
  for (const file of BUILD_FILES) {
    const path = resolve(distDir, file);
    if (!existsSync(path)) continue;
    found = true;
    hash.update(readFileSync(path));
  }
  return found ? hash.digest("hex").slice(0, 12) : "dev";
}
