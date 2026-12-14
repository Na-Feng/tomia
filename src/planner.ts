import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { stringify } from "yaml";
import type { EngineAdapter, EngineEvent, ProjectConfig, RoleSpec, SessionSpec, TaskBrief } from "./types.js";
import { parseTaskList } from "./config.js";
import { taskPlanJsonSchema } from "./schemas.js";
import type { RuntimePaths } from "./paths.js";
import type { ProviderStore } from "./providers.js";
import { buildRoutedSessionSpec } from "./session-routing.js";

export async function planRequirement(
  project: string,
  config: ProjectConfig,
  adapter: EngineAdapter,
  paths: RuntimePaths,
  requirement: string,
  options?: { providers?: ProviderStore; roleOverride?: Partial<RoleSpec>; signal?: AbortSignal },
): Promise<TaskBrief[]> {
  if (options?.signal?.aborted) throw new Error("规划已取消");
  const roleName = config.pipeline.roles.planner ? "planner" : Object.keys(config.pipeline.roles)[0];
  const role = roleName ? config.pipeline.roles[roleName] : undefined;
  if (!roleName || !role) throw new Error("No configured role is available for planning");
  const effectiveRole: RoleSpec = { ...role, ...(options?.roleOverride ?? {}) };
  const routed = buildRoutedSessionSpec({
    runtime: paths.runtime, projectRoot: project, cwd: project, taskId: "planner",
    sessionId: `planner-${Date.now()}`, workerId: "planner", role: "planner", engine: effectiveRole.engine,
    providerSource: effectiveRole.provider_source ?? "native",
    ...(effectiveRole.provider_id ? { providerId: effectiveRole.provider_id } : {}),
    ...(effectiveRole.magpie_base_url ? { magpieBaseUrl: effectiveRole.magpie_base_url } : {}),
    ...(effectiveRole.model ? { model: effectiveRole.model } : {}),
    ...(effectiveRole.effort ? { effort: effectiveRole.effort } : {}),
    access: "read_only", sandbox: effectiveRole.sandbox,
    systemPrompt: "You decompose a software requirement into independent, verifiable tasks. Inspect the repository before planning. Return only the required JSON.",
    environment: config.environment,
    ...(options?.providers ? { providers: options.providers } : {}),
  });
  const spec: SessionSpec = {
    ...routed.spec,
    ...(effectiveRole.command ? { command: effectiveRole.command } : {}),
    ...(effectiveRole.args ? { args: effectiveRole.args } : {}),
  };
  const handle = await adapter.open(spec);
  let closed = false;
  const closeHandle = () => {
    if (closed) return Promise.resolve();
    closed = true;
    return adapter.close(handle);
  };
  let cancelTurn: () => void = () => undefined;
  const onAbort = () => cancelTurn();
  options?.signal?.addEventListener("abort", onAbort, { once: true });
  const text = await new Promise<string>((resolveTurn, reject) => {
    let output = "";
    let structured: unknown;
    const timer = setTimeout(() => {
      void closeHandle().then(
        () => reject(new Error("Planning timed out after 10 minutes")),
        (error: unknown) => reject(error),
      );
    }, 600_000);
    cancelTurn = () => {
      clearTimeout(timer);
      void closeHandle().then(
        () => reject(new Error("规划已取消")),
        (error: unknown) => reject(error),
      );
    };
    void (async () => {
      try {
        await adapter.sendTurn(handle, {
          text: `需求：\n${requirement}\n\n输出 {"tasks":[任务]}。每个任务必须包含 id,title,goal,acceptance,scope.paths,non_goals,depends_on。不要输出其他文本。`,
          messageId: `plan-${Date.now()}`, outputSchema: taskPlanJsonSchema,
        });
        for await (const event of adapter.events(handle) as AsyncIterable<EngineEvent>) {
          if (event.type === "approval.requested") await adapter.respond(handle, event.requestId, { approved: false, reason: "Planning is read-only" });
          else if (event.type === "message.completed") { output = event.text; if (event.structured !== undefined) structured = event.structured; }
          else if (event.type === "turn.failed") throw new Error(`Planner failed: ${event.kind}: ${event.message}`);
          else if (event.type === "turn.completed") {
            clearTimeout(timer);
            resolveTurn(structured === undefined ? output : JSON.stringify(structured));
            return;
          }
        }
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    })();
  }).finally(() => {
    options?.signal?.removeEventListener("abort", onAbort);
    return closeHandle();
  });
  return parseTaskList(JSON.parse(extractJson(text)) as unknown);
}

export function writePlannedTasks(project: string, tasks: TaskBrief[]): string[] {
  mkdirSync(resolve(project, ".tomia/tasks"), { recursive: true });
  const paths: string[] = [];
  for (const task of tasks) {
    const path = resolve(project, ".tomia/tasks", `${task.id}.yaml`);
    writeFileSync(path, stringify(task), { mode: 0o600 });
    paths.push(path);
  }
  return paths;
}

function extractJson(text: string): string {
  try { JSON.parse(text); return text; } catch { /* fall through to fenced JSON */ }
  const match = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (match?.[1]) return match[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Planner returned no JSON object");
  return text.slice(start, end + 1);
}
