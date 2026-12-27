import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { Database } from "./db.js";
import type { LogLevel, Logger } from "./log.js";
import { buildDaemonDiagnosticFiles, ClientErrorRateLimiter, readRecentLogEntries } from "./diagnostics.js";
import type { RuntimePaths } from "./paths.js";
import type { Orchestrator } from "./orchestrator.js";
import type { ThreadManager } from "./threads.js";
import type { ThreadLifecycleService } from "./thread-lifecycle.js";
import type { McpGateway } from "./mcp.js";
import type { WebConsole, RpcRequestContext } from "./web.js";
import type { LanAccessManager } from "./lan-access.js";
import type { LanDiscoveryResponder } from "./lan-discovery.js";
import type { PipelineService } from "./pipeline-service.js";
import type { ProviderStore } from "./providers.js";
import type { CollabConfigStore } from "./collab-config.js";
import type { CollabManager } from "./collab.js";
import type { FusionConfigStore } from "./fusion-config.js";
import type { FusionManager } from "./fusion.js";
import type { AssistantStore } from "./assistants.js";
import type { AssistantManager } from "./assistant-runtime.js";
import type { UpdateChecker } from "./update-check.js";
import { PROVIDER_PRESETS } from "./providers.js";
import { resolveAgyBinary } from "./adapters/acp-shared.js";
import { loadTasks, validateTasks } from "./config.js";
import { discoverEnvironment } from "./discovery.js";
import { discoverGlobalSkills, discoverWorkspaceSkills } from "./skills.js";
import { browseLocalDirectories, inspectWorkspaceDirectory, listWorkspaceFiles, listWorkspaceTree, readWorkspaceFile, writeWorkspaceFile, type FileLineEnding } from "./workspace.js";
import { handleGitRpc } from "./rpc-git.js";
import type { GitWorkspaceWatcher } from "./git-watch.js";
import { formatAttachmentsForPrompt } from "./attachments.js";
import { listGitContextSources, materializeGitContext, fetchUrlContext } from "./context-sources.js";
import { TOMIA_VERSION } from "./version.js";
import { validateRpcParams } from "./rpc-schema.js";
import { processSupervisor } from "./process-supervisor.js";
import type { CommandLog } from "./persistence/command-log.js";
import { inspectStorageUsage, runStorageMaintenance } from "./persistence/maintenance.js";
import type { DiscoverySnapshot } from "./types.js";
import type { ContextAttachment, ApprovalRuleMatchKind, ApprovalRuleScope, CollabConfig, CustomModelConfig, EngineAdapter, EngineName, EngineSettingsRecord, FusionConfig, FusionOverrides, ImageAttachment, ProviderProtocol, ProviderSource, PipelineSpec, RememberRuleInput, RoleSpec, TaskBrief, ThreadInteractionMode, ThreadPermissionMode, ThreadRecord, CollabOverrides } from "./types.js";

const execFileAsync = promisify(execFile);

const IDEMPOTENT_METHODS = new Set([
  "run.create", "thread.send", "approval.decide", "task.retry", "task.skip",
  "queue.update", "queue.cancel", "queue.merge", "queue.move", "workspace.merge", "workspace.merge_abort", "workspace.stage", "workspace.unstage", "workspace.discard", "workspace.commit", "workspace.write_file",
  "workspace.branch_create", "workspace.branch_checkout", "workspace.branch_delete", "workspace.fetch", "workspace.pull", "workspace.push",
  "workspace.stash_push", "workspace.stash_apply", "workspace.stash_pop", "workspace.stash_drop", "workspace.worktree_prune", "thread.rewind_turn_changes",
  "workspace.recent.remove", "providers.save", "settings.engines.save", "collab.start",
  "thread.archive", "thread.archive_batch", "thread.restore", "thread.restore_batch",
  "thread.delete", "thread.delete_batch", "thread.purge_archived", "diagnostics.log_level.set", "storage.cleanup",
  "lan.enable", "lan.disable", "lan.pair_code.cancel", "lan.devices.revoke",
]);

const LOCAL_ONLY_METHODS = new Set([
  "daemon.shutdown",
  "lan.status",
  "lan.enable",
  "lan.disable",
  "lan.pair_code.create",
  "lan.pair_code.cancel",
  "lan.devices.list",
  "lan.devices.revoke",
]);

export interface RpcRouterContext {
  paths: RuntimePaths;
  hasDefaultProject?: boolean;
  db: Database;
  log: Logger;
  orchestrator: Orchestrator;
  pipeline: PipelineService;
  threads: ThreadManager;
  lifecycle: ThreadLifecycleService;
  providers: ProviderStore;
  collab: CollabManager;
  collabConfig: CollabConfigStore;
  fusion: FusionManager;
  fusionConfig: FusionConfigStore;
  assistants: AssistantStore;
  assistantRuns: AssistantManager;
  adapters: Map<string, EngineAdapter>;
  updater: UpdateChecker;
  commandLog: CommandLog;
  web: WebConsole;
  lanAccess?: LanAccessManager;
  lanDiscovery?: LanDiscoveryResponder;
  gitWatch?: GitWorkspaceWatcher;
  gateway: McpGateway;
  buildId: string;
  defaultEngine: EngineName;
  getDiscoveryCache: () => { at: number; data: DiscoverySnapshot } | undefined;
  setDiscoveryCache: (value: { at: number; data: DiscoverySnapshot } | undefined) => void;
  requestShutdown: () => void;
}

export class RpcRouter {
  private readonly clientErrorLimiter = new ClientErrorRateLimiter();
  constructor(private readonly ctx: RpcRouterContext) {}

  async handle(method: string, params: Record<string, unknown>, context: RpcRequestContext = { source: "local" }): Promise<unknown> {
    if (context.source === "lan" && LOCAL_ONLY_METHODS.has(method)) {
      const error = new Error(`Method ${method} is forbidden from remote LAN connections`) as Error & { code: number };
      error.code = -32003;
      this.ctx.log.info("rpc.lan.forbidden", { method, device_id: context.deviceId });
      throw error;
    }
    validateRpcParams(method, params);
    const rawKey = typeof params.idempotency_key === "string" && params.idempotency_key ? params.idempotency_key : undefined;
    if (!rawKey || !IDEMPOTENT_METHODS.has(method)) return this.dispatch(method, params);
    const key = `${method}:${rawKey}`;
    const claim = this.ctx.commandLog.claim(key, method);
    if (claim.status === "done") return claim.result;
    if (claim.status === "pending") throw new Error(`Duplicate in-flight request: ${method}`);
    try {
      const result = await this.dispatch(method, params);
      this.ctx.commandLog.complete(key, result);
      return result;
    } catch (error) {
      this.ctx.commandLog.release(key);
      throw error;
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    const ctx = this.ctx;
    const hasDefaultProject = ctx.hasDefaultProject !== false;
    const defaultProject = hasDefaultProject ? ctx.paths.project : "";
    if (method === "ping") return { ok: true, project: defaultProject, pid: process.pid, web: ctx.web.address, mcp: ctx.gateway.url() };
    if (method === "daemon.shutdown") { setImmediate(() => ctx.requestShutdown()); return { ok: true }; }
    if (method.startsWith("lan.")) return this.handleLanRpc(method, params);
    if (method === "project.list") return hasDefaultProject ? [{ root: ctx.paths.project, socket: ctx.paths.socket }] : [];
    if (method === "project.open") return { root: defaultProject, socket: ctx.paths.socket };
    if (method === "events.subscribe") {
      const since = Number(params.since ?? ctx.db.latestSeq());
      return { since: ctx.db.latestSeq(), events: ctx.db.events(since, 5000) };
    }
    if (method === "pipeline.status") return ctx.pipeline.status(maybeString(params.project_root));
    if (method === "pipeline.init") return ctx.pipeline.init(maybeString(params.project_root));
    if (method === "pipeline.config.get") return ctx.pipeline.configGet();
    if (method === "pipeline.config.save") return ctx.pipeline.configSave(params.pipeline as PipelineSpec);
    if (method === "pipeline.tasks.list") return ctx.pipeline.tasksList();
    if (method === "pipeline.tasks.save") return ctx.pipeline.tasksSave(params.tasks as TaskBrief[], Boolean(params.replace_all));
    if (method === "pipeline.tasks.delete") return ctx.pipeline.tasksDelete(required(params.id));
    if (method === "pipeline.plan") return ctx.pipeline.plan(required(params.requirement), params.role_override as Partial<RoleSpec> | undefined);
    if (method === "pipeline.plan.cancel") return ctx.pipeline.cancelPlan();
    if (method === "run.create") {
      const tasks = params.tasks as TaskBrief[];
      validateTasks(tasks);
      if (params.save_to_disk === true) ctx.pipeline.tasksSave(tasks, false);
      const run = await ctx.orchestrator.createRun(ctx.paths.project, tasks, maybeString(params.integration_branch));
      void ctx.orchestrator.tick();
      return run;
    }
    if (method === "run.list") return ctx.orchestrator.runs();
    if (method === "run.get") return ctx.orchestrator.run(required(params.run_id));
    if (method === "run.status") {
      const run = ctx.orchestrator.run(required(params.run_id));
      if (!run) throw new Error(`Run not found: ${params.run_id}`);
      return { run, tasks: ctx.orchestrator.tasks(run.id), workers: ctx.orchestrator.workers(run.id) };
    }
    if (method === "run.pause") return ctx.orchestrator.pauseRun(required(params.run_id));
    if (method === "run.resume") return ctx.orchestrator.resumeRun(required(params.run_id));
    if (method === "run.cancel") { await ctx.orchestrator.cancelRun(required(params.run_id)); return { ok: true }; }
    if (method === "run.report") return { path: await ctx.orchestrator.generateReport(required(params.run_id)) };
    if (method === "run.detail") return ctx.pipeline.runDetail(required(params.run_id));
    if (method === "run.diff") return ctx.pipeline.runDiff(required(params.run_id), maybeString(params.file));
    if (method === "run.merge") return ctx.pipeline.runMerge(required(params.run_id), params.mode === "ff-only" ? "ff-only" : "auto");
    if (method === "run.report.get") return ctx.pipeline.runReportGet(required(params.run_id));
    if (method === "task.list") return ctx.orchestrator.tasks(maybeString(params.run_id));
    if (method === "task.get") {
      const task = ctx.orchestrator.task(required(params.task_id));
      if (!task) throw new Error(`Task not found: ${params.task_id}`);
      return task;
    }
    if (method === "task.retry") return ctx.orchestrator.retryTask(required(params.task_id));
    if (method === "task.skip") return ctx.orchestrator.skipTask(required(params.task_id));
    if (method === "worker.list") return ctx.orchestrator.workers(maybeString(params.run_id));
    if (method === "worker.spawn") return ctx.orchestrator.spawnWorker(required(params.task_id), required(params.role));
    if (method === "worker.send") return { message_id: ctx.orchestrator.workerSend(required(params.worker_id), required(params.message), (params.delivery as "queue" | "steer" | "interrupt" | undefined) ?? "queue") };
    if (method === "worker.interrupt") { await ctx.orchestrator.workerInterrupt(required(params.worker_id)); return { ok: true }; }
    if (method === "worker.archive") { await ctx.orchestrator.archiveWorker(required(params.worker_id)); return { ok: true }; }
    if (method === "queue.list") return ctx.orchestrator.queue.list(required(params.worker_id));
    if (method === "queue.update") return ctx.orchestrator.queue.update(required(params.message_id), Number(params.version), required(params.body));
    if (method === "queue.cancel") return ctx.orchestrator.queue.cancel(required(params.message_id));
    if (method === "queue.merge") return ctx.orchestrator.queue.merge(required(params.worker_id), params.message_ids as string[]);
    if (method === "queue.resolve") return ctx.orchestrator.queue.resolveUncertain(required(params.message_id), params.action === "drop" ? "drop" : "retry");
    if (method === "queue.move") { ctx.orchestrator.queue.move(required(params.message_id), Number(params.position)); return { ok: true }; }
    if (method === "approval.list") return ctx.orchestrator.pendingApprovals();
    if (method === "approval.decide") {
      await ctx.orchestrator.decideApproval(required(params.approval_id), Boolean(params.approved), maybeString(params.by) ?? "human", params.value, {
        ...(maybeString(params.reason) ? { reason: maybeString(params.reason) } : {}),
        ...(params.remember_rule && typeof params.remember_rule === "object" ? { remember_rule: params.remember_rule as RememberRuleInput } : {}),
      });
      return { ok: true };
    }
    if (method === "policy.get") return ctx.orchestrator.policyStore.getSnapshot();
    if (method === "policy.save") {
      const saved = ctx.orchestrator.policyStore.savePolicy(params.policy ?? params);
      ctx.orchestrator.setPolicy(saved);
      ctx.orchestrator.approvals.reevaluatePending();
      return ctx.orchestrator.policyStore.getSnapshot();
    }
    if (method === "policy.rules.list") return ctx.orchestrator.policyStore.listRules(maybeString(params.project_root));
    if (method === "policy.rules.add") {
      const rule = ctx.orchestrator.policyStore.addRule({
        scope: params.scope === "project" ? "project" : "global",
        ...(maybeString(params.project_root) ? { project_root: maybeString(params.project_root) } : {}),
        match_kind: required(params.match_kind) as ApprovalRuleMatchKind,
        pattern: required(params.pattern),
        ...(params.action === "deny" ? { action: "deny" as const } : {}),
        ...(maybeString(params.note) ? { note: maybeString(params.note) } : {}),
        ...(params.enabled === undefined ? {} : { enabled: Boolean(params.enabled) }),
      });
      ctx.orchestrator.approvals.reevaluatePending();
      return rule;
    }
    if (method === "policy.rules.update") {
      const patch: Partial<Pick<import("./types.js").ApprovalRule, "enabled" | "pattern" | "note" | "action" | "scope" | "project_root" | "match_kind">> = {};
      if (params.enabled !== undefined) patch.enabled = Boolean(params.enabled);
      if (maybeString(params.pattern)) patch.pattern = maybeString(params.pattern);
      if (params.note !== undefined) patch.note = String(params.note);
      if (params.action === "allow" || params.action === "deny") patch.action = params.action;
      if (params.scope === "global" || params.scope === "project") patch.scope = params.scope as ApprovalRuleScope;
      if (maybeString(params.project_root)) patch.project_root = maybeString(params.project_root);
      if (maybeString(params.match_kind)) patch.match_kind = maybeString(params.match_kind) as ApprovalRuleMatchKind;
      const rule = ctx.orchestrator.policyStore.updateRule(required(params.id), patch);
      ctx.orchestrator.approvals.reevaluatePending();
      return rule;
    }
    if (method === "policy.rules.delete") {
      ctx.orchestrator.policyStore.deleteRule(required(params.id));
      ctx.orchestrator.approvals.reevaluatePending();
      return { ok: true, rules: ctx.orchestrator.policyStore.listRules() };
    }
    if (method === "artifact.get") return ctx.orchestrator.readArtifact(required(params.uri), {
      ...(params.offset === undefined ? {} : { offset: Number(params.offset) }), ...(params.limit === undefined ? {} : { limit: Number(params.limit) }),
      ...(params.grep === undefined ? {} : { grep: String(params.grep) }),
    });
    if (method === "note.add") { ctx.orchestrator.addNote(required(params.task_id), required(params.body)); return { ok: true }; }
    if (method === "bootstrap") {
      const discovery = ctx.getDiscoveryCache();
      const allThreads = ctx.threads.list(true);
      const activeThreads = allThreads.filter((item) => item.status !== "ARCHIVED");
      return {
        project: defaultProject,
        threads: activeThreads,
        archived_count: allThreads.length - activeThreads.length,
        recent_workspaces: await ctx.threads.recentWorkspaces(),
        runs: ctx.orchestrator.runs(),
        tasks: ctx.orchestrator.tasks(),
        workers: ctx.orchestrator.workers(),
        approvals: ctx.orchestrator.pendingApprovals(),
        latest_seq: ctx.db.latestSeq(),
        app_version: TOMIA_VERSION,
        daemon_build_id: ctx.buildId,
        pipeline_initialized: hasDefaultProject && existsSync(resolve(ctx.paths.project, ".tomia/pipeline.yaml")),
        collab_config: ctx.collabConfig.get({ defaultEngine: ctx.defaultEngine, ...(discovery ? { discovery: discovery.data } : {}) }),
        fusion_config: ctx.fusionConfig.get({ defaultEngine: ctx.defaultEngine, ...(discovery ? { discovery: discovery.data } : {}) }),
        assistants: ctx.assistants.list(),
      };
    }
    if (method === "collab.config.get") {
      const discovery = ctx.getDiscoveryCache();
      return ctx.collabConfig.get({ defaultEngine: ctx.defaultEngine, ...(discovery ? { discovery: discovery.data } : {}) });
    }
    if (method === "collab.config.save") return ctx.collabConfig.save(params as unknown as CollabConfig);
    if (method === "fusion.config.get") {
      const discovery = ctx.getDiscoveryCache();
      return ctx.fusionConfig.get({ defaultEngine: ctx.defaultEngine, ...(discovery ? { discovery: discovery.data } : {}) });
    }
    if (method === "fusion.config.save") return ctx.fusionConfig.save(params as unknown as FusionConfig);
    if (method === "fusion.sidekick.reset") {
      await ctx.fusion.closeSession(required(params.thread_id), true);
      return { ok: true };
    }
    if (method === "assistant.list") return ctx.assistants.list();
    if (method === "assistant.save") return ctx.assistants.save(params as unknown as Parameters<AssistantStore["save"]>[0]);
    if (method === "assistant.delete") {
      const id = required(params.id);
      if (ctx.assistantRuns.hasActiveRuns(id)) throw new Error("助手正在运行，请先停止后再删除");
      await ctx.assistantRuns.closeAssistant(id);
      ctx.assistants.delete(id);
      return { ok: true };
    }
    if (method === "assistant.duplicate") return ctx.assistants.duplicate(required(params.id));
    if (method === "assistant.run.interrupt") return ctx.assistantRuns.interrupt(required(params.thread_id), maybeString(params.run_id));
    if (method === "assistant.run.continue") return ctx.assistantRuns.continueDispatch(required(params.thread_id), required(params.dispatch_id));
    if (method === "assistant.session.reset") { await ctx.assistantRuns.resetSession(required(params.thread_id), required(params.assistant_id)); return { ok: true }; }
    if (method === "providers.presets") return PROVIDER_PRESETS;
    if (method === "providers.list") return ctx.providers.listSafe();
    if (method === "providers.save") {
      const result = ctx.providers.save({
        ...(maybeString(params.id) ? { id: maybeString(params.id) } : {}),
        name: required(params.name),
        ...(maybeString(params.preset) ? { preset: maybeString(params.preset) } : {}),
        ...(params.enabled === undefined ? {} : { enabled: Boolean(params.enabled) }),
        protocol: required(params.protocol) as ProviderProtocol,
        base_url: required(params.base_url),
        ...(maybeString(params.anthropic_base_url) ? { anthropic_base_url: maybeString(params.anthropic_base_url) } : {}),
        ...(params.headers && typeof params.headers === "object" ? { headers: params.headers as Record<string, string> } : {}),
        models: Array.isArray(params.models) ? params.models as CustomModelConfig[] : [],
        ...(params.api_key === undefined ? {} : { api_key: String(params.api_key) }),
        ...(params.clear_key === true ? { clear_key: true } : {}),
      });
      ctx.setDiscoveryCache(undefined);
      return result;
    }
    if (method === "providers.delete") {
      ctx.providers.delete(required(params.id));
      ctx.setDiscoveryCache(undefined);
      return { ok: true };
    }
    if (method === "providers.test") return ctx.providers.testConnection(params as Parameters<ProviderStore["testConnection"]>[0]);
    if (method === "providers.fetch_models") return ctx.providers.fetchModels(params as Parameters<ProviderStore["fetchModels"]>[0]);
    if (method === "settings.engines.get") return ctx.providers.getEngineSettings();
    if (method === "settings.engines.save") {
      const result = ctx.providers.saveEngineSettings(params as EngineSettingsRecord);
      ctx.setDiscoveryCache(undefined);
      return result;
    }
    if (method === "providers.discover") {
      const force = Boolean(params.force_refresh);
      const cached = ctx.getDiscoveryCache();
      if (!force && cached && !cached.data.partial && Date.now() - cached.at < 10_000) return cached.data;
      const data = await discoverEnvironment({ adapters: ctx.adapters, engineSettings: ctx.providers.getEngineSettings(), customProviders: ctx.providers.listSafe(), runtimeDir: ctx.paths.runtime, forceRefresh: force });
      ctx.setDiscoveryCache({ at: Date.now(), data });
      return data;
    }
    if (method === "fs.browse") return browseLocalDirectories(maybeString(params.path), Boolean(params.show_hidden), undefined, ctx.paths.runtime);
    if (method === "fs.pick") return pickNativeDirectory();
    if (method === "workspace.inspect") return inspectWorkspaceDirectory(required(params.path), undefined, ctx.paths.runtime);
    if (method === "workspace.recent") return ctx.threads.recentWorkspaces();
    if (method === "workspace.recent.remove") return ctx.threads.removeRecentWorkspace(required(params.path));
    if (method === "thread.list") return ctx.threads.list(Boolean(params.include_archived));
    if (method === "thread.get") {
      const detail = ctx.threads.get(required(params.thread_id));
      return { ...detail, collab_run: ctx.collab.getRunForThread(detail.thread.id) ?? null };
    }
    if (method === "thread.create") {
      const source = maybeString(params.provider_source);
      return ctx.threads.create({
        ...(maybeString(params.engine) ? { engine: maybeString(params.engine) as EngineName } : {}),
        ...(source === "magpie" || source === "native" || source === "custom" ? { provider_source: source as ProviderSource } : {}),
        ...(maybeString(params.provider_id) ? { provider_id: maybeString(params.provider_id) } : {}),
        ...(maybeString(params.magpie_base_url) ? { magpie_base_url: maybeString(params.magpie_base_url) } : {}),
        ...(maybeString(params.model) ? { model: maybeString(params.model) } : {}),
        ...(maybeString(params.effort) ? { effort: maybeString(params.effort) } : {}),
        ...(maybeString(params.project_root) ? { project_root: maybeString(params.project_root) } : {}),
        workspace_mode: params.workspace_mode === "worktree" ? "worktree" : params.workspace_mode === "none" ? "none" : "project",
        ...(maybeString(params.title) ? { title: maybeString(params.title) } : {}),
        ...(params.interaction_mode === "code" || params.interaction_mode === "collab" || params.interaction_mode === "fusion" ? { interaction_mode: params.interaction_mode as ThreadInteractionMode } : {}),
        ...(params.permission_mode === "auto" || params.permission_mode === "ask" ? { permission_mode: params.permission_mode as ThreadPermissionMode } : {}),
        ...(params.collab_overrides && typeof params.collab_overrides === "object" ? { collab_overrides: params.collab_overrides as CollabOverrides } : {}),
        ...(params.fusion_overrides && typeof params.fusion_overrides === "object" ? { fusion_overrides: params.fusion_overrides as FusionOverrides } : {}),
      });
    }
    if (method === "thread.rename") return ctx.threads.rename(required(params.thread_id), required(params.title));
    if (method === "thread.configure") {
      const threadId = required(params.thread_id);
      if (ctx.collab.isRunning(threadId)) throw new Error("Ensemble 正在执行，请先停止后再修改配置");
      const source = maybeString(params.provider_source);
      return ctx.threads.configure(threadId, {
        engine: required(params.engine) as EngineName,
        ...(source === "magpie" || source === "native" || source === "custom" ? { provider_source: source as ProviderSource } : {}),
        ...(maybeString(params.provider_id) ? { provider_id: maybeString(params.provider_id) } : {}),
        ...(maybeString(params.magpie_base_url) ? { magpie_base_url: maybeString(params.magpie_base_url) } : {}),
        ...(maybeString(params.model) ? { model: maybeString(params.model) } : {}),
        ...(maybeString(params.effort) ? { effort: maybeString(params.effort) } : {}),
        ...(params.interaction_mode === "code" || params.interaction_mode === "collab" || params.interaction_mode === "fusion" ? { interaction_mode: params.interaction_mode as ThreadInteractionMode } : {}),
        ...(params.permission_mode === "auto" || params.permission_mode === "ask" ? { permission_mode: params.permission_mode as ThreadPermissionMode } : {}),
        ...(params.collab_overrides && typeof params.collab_overrides === "object" ? { collab_overrides: params.collab_overrides as CollabOverrides } : {}),
        ...(params.fusion_overrides && typeof params.fusion_overrides === "object" ? { fusion_overrides: params.fusion_overrides as FusionOverrides } : {}),
      });
    }
    if (method === "thread.set_permission") return ctx.threads.setPermissionMode(required(params.thread_id), required(params.mode) as ThreadPermissionMode);
    if (method === "thread.queue.cancel") return ctx.threads.cancelQueued(required(params.thread_id), required(params.message_id));
    if (method === "thread.queue.promote") return ctx.threads.promoteQueued(required(params.thread_id), required(params.message_id));
    if (method === "thread.queue.resume") return ctx.threads.resumeQueue(required(params.thread_id));
    if (method === "thread.search") {
      return ctx.lifecycle.search(typeof params.query === "string" ? params.query : "", {
        include_archived: Boolean(params.include_archived),
        ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
      });
    }
    if (method === "thread.fork") {
      const source = maybeString(params.provider_source);
      return ctx.lifecycle.fork({
        thread_id: required(params.thread_id),
        ...(typeof params.up_to_seq === "number" ? { up_to_seq: params.up_to_seq } : {}),
        ...(maybeString(params.engine) ? { engine: required(params.engine) as EngineName } : {}),
        ...(source === "magpie" || source === "native" || source === "custom" ? { provider_source: source as ProviderSource } : {}),
        ...(maybeString(params.provider_id) ? { provider_id: maybeString(params.provider_id) } : {}),
        ...(maybeString(params.magpie_base_url) ? { magpie_base_url: maybeString(params.magpie_base_url) } : {}),
        ...(maybeString(params.model) ? { model: maybeString(params.model) } : {}),
        ...(maybeString(params.effort) ? { effort: maybeString(params.effort) } : {}),
        ...(maybeString(params.title) ? { title: maybeString(params.title) } : {}),
      });
    }
    if (method === "thread.restore") return ctx.lifecycle.restore(required(params.thread_id));
    if (method === "thread.restore_batch") return ctx.lifecycle.restoreThreadsBatch(params.thread_ids as string[]);
    if (method === "thread.delete") return ctx.lifecycle.deleteThread(required(params.thread_id));
    if (method === "thread.delete_batch") return ctx.lifecycle.deleteThreadsBatch(params.thread_ids as string[]);
    if (method === "thread.purge_archived") return ctx.lifecycle.purgeArchivedThreads();
    if (method === "thread.export") {
      return ctx.lifecycle.exportThread(required(params.thread_id), {
        ...(params.format === "json" ? { format: "json" as const } : {}),
        ...(params.include_thinking !== undefined ? { include_thinking: Boolean(params.include_thinking) } : {}),
        ...(params.include_tools !== undefined ? { include_tools: Boolean(params.include_tools) } : {}),
      });
    }
    if (method === "thread.compact") {
      return ctx.lifecycle.compact({
        thread_id: required(params.thread_id),
        ...(maybeString(params.focus) ? { focus: maybeString(params.focus) } : {}),
      });
    }
    if (method === "thread.handoff") {
      const handoffSource = maybeString(params.provider_source);
      return ctx.lifecycle.handoff({
        thread_id: required(params.thread_id),
        ...(maybeString(params.focus) ? { focus: maybeString(params.focus) } : {}),
        ...(maybeString(params.engine) ? { engine: required(params.engine) as EngineName } : {}),
        ...(handoffSource === "magpie" || handoffSource === "native" || handoffSource === "custom" ? { provider_source: handoffSource as ProviderSource } : {}),
        ...(maybeString(params.provider_id) ? { provider_id: maybeString(params.provider_id) } : {}),
        ...(maybeString(params.magpie_base_url) ? { magpie_base_url: maybeString(params.magpie_base_url) } : {}),
        ...(maybeString(params.model) ? { model: maybeString(params.model) } : {}),
        ...(maybeString(params.effort) ? { effort: maybeString(params.effort) } : {}),
        ...(maybeString(params.title) ? { title: maybeString(params.title) } : {}),
      });
    }
    if (method === "skills.list") {
      const threadId = maybeString(params.thread_id);
      const force = Boolean(params.force);
      if (threadId) {
        const { thread } = ctx.threads.get(threadId);
        if (thread.workspace_mode === "none") return discoverGlobalSkills({ force });
        return discoverWorkspaceSkills(thread.cwd, { force });
      }
      if (!hasDefaultProject) return discoverGlobalSkills({ force });
      return discoverWorkspaceSkills(ctx.paths.project, { force });
    }
    if (method === "thread.switch_and_retry") {
      const threadId = required(params.thread_id);
      if (ctx.collab.isRunning(threadId)) throw new Error("Ensemble 正在执行，请先停止后再切换模型续跑");
      const source = maybeString(params.provider_source);
      return ctx.threads.switchModelAndRetry(threadId, {
        engine: required(params.engine) as EngineName,
        ...(source === "magpie" || source === "native" || source === "custom" ? { provider_source: source as ProviderSource } : {}),
        ...(maybeString(params.provider_id) ? { provider_id: maybeString(params.provider_id) } : {}),
        ...(maybeString(params.magpie_base_url) ? { magpie_base_url: maybeString(params.magpie_base_url) } : {}),
        ...(maybeString(params.model) ? { model: maybeString(params.model) } : {}),
        ...(maybeString(params.effort) ? { effort: maybeString(params.effort) } : {}),
        ...(params.interaction_mode === "code" || params.interaction_mode === "collab" || params.interaction_mode === "fusion" ? { interaction_mode: params.interaction_mode as ThreadInteractionMode } : {}),
        ...(params.permission_mode === "auto" || params.permission_mode === "ask" ? { permission_mode: params.permission_mode as ThreadPermissionMode } : {}),
      });
    }
    if (method === "thread.archive") {
      const threadId = required(params.thread_id);
      if (ctx.collab.isRunning(threadId)) await ctx.collab.stop(threadId);
      const thread = ctx.db.get<ThreadRecord>("thread", threadId);
      if (thread && ctx.lifecycle.isBusy(thread)) throw new Error("请先停止会话后再归档");
      return ctx.threads.archive(threadId);
    }
    if (method === "thread.archive_batch") return ctx.lifecycle.archiveThreadsBatch(params.thread_ids as string[]);
    if (method === "thread.send") {
      const threadId = required(params.thread_id);
      const delivery = maybeString(params.delivery);
      const { thread } = ctx.threads.get(threadId);
      const attachments = Array.isArray(params.attachments) ? params.attachments as ContextAttachment[] : [];
      const assistants = Array.isArray(params.assistants) ? params.assistants.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
      if (assistants.length > 0 && (thread.interaction_mode ?? "code") === "collab") throw new Error("Ensemble 模式不支持唤起助手，请切换到编码或 Tandem 模式");
      const input = {
        text: typeof params.text === "string" ? params.text : "",
        ...(Array.isArray(params.images) ? { images: params.images as ImageAttachment[] } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(assistants.length ? { assistants } : {}),
      };
      if ((thread.interaction_mode ?? "code") === "collab") {
        const attachmentBlock = formatAttachmentsForPrompt(attachments, ctx.orchestrator.artifacts);
        const result = await ctx.collab.start(threadId, { text: attachmentBlock ? `${attachmentBlock}\n\n${input.text}` : input.text, ...(Array.isArray(params.images) ? { images: params.images as ImageAttachment[] } : {}) });
        return { ...result, delivery: "collab" };
      }
      return ctx.threads.send(threadId, {
        ...input,
        ...(delivery === "queue" || delivery === "steer" || delivery === "interrupt" ? { delivery } : {}),
      });
    }
    if (method === "thread.interrupt") {
      const threadId = required(params.thread_id);
      if (ctx.collab.isRunning(threadId)) await ctx.collab.stop(threadId);
      else await ctx.threads.interrupt(threadId);
      return { ok: true };
    }
    if (method === "collab.get") {
      const run = maybeString(params.run_id) ? ctx.collab.getRun(required(params.run_id)) : maybeString(params.thread_id) ? ctx.collab.getRunForThread(required(params.thread_id)) : undefined;
      return { run: run ?? null };
    }
    if (method === "collab.start") {
      return ctx.collab.start(required(params.thread_id), {
        text: typeof params.text === "string" ? params.text : "",
        ...(Array.isArray(params.images) ? { images: params.images as ImageAttachment[] } : {}),
        ...(params.overrides && typeof params.overrides === "object" ? { overrides: params.overrides as CollabOverrides } : {}),
      });
    }
    if (method === "collab.stop") return { ok: true, run: await ctx.collab.stop(required(params.thread_id)) ?? null };
    if (method === "collab.resume") return { ok: true, run: await ctx.collab.resume(required(params.thread_id)) };
    if (method === "run.start_from_tasks") {
      const tasks = loadTasks(ctx.paths.project);
      const run = await ctx.orchestrator.createRun(ctx.paths.project, tasks, maybeString(params.integration_branch));
      void ctx.orchestrator.tick();
      return run;
    }
    if (method === "task.detail") return ctx.pipeline.taskDetail(required(params.task_id), params.since_item_seq === undefined ? undefined : Number(params.since_item_seq));
    if (method === "task.handoff_thread") return ctx.pipeline.handoffTaskToThread(required(params.task_id));
    if (method === "context.git_sources") {
      const threadId = maybeString(params.thread_id);
      if (threadId) {
        const { thread } = ctx.threads.get(threadId);
        if (thread.workspace_mode === "none") return { sources: [] };
        return { sources: await listGitContextSources(thread.cwd) };
      }
      if (!hasDefaultProject) return { sources: [] };
      return { sources: await listGitContextSources(ctx.paths.project) };
    }
    if (method === "context.git_attach") {
      const threadId = maybeString(params.thread_id);
      const thread = threadId ? ctx.threads.get(threadId).thread : undefined;
      if (thread?.workspace_mode === "none") throw new Error("自由对话模式未绑定工作目录");
      if (!thread && !hasDefaultProject) throw new Error("请先选择工作目录");
      const cwd = thread ? thread.cwd : ctx.paths.project;
      const kind = params.kind === "staged" || params.kind === "commit" ? params.kind : "unstaged";
      return materializeGitContext(cwd, { kind, ...(typeof params.ref === "string" ? { ref: params.ref } : {}) }, ctx.orchestrator.artifacts);
    }
    if (method === "context.fetch_url") return fetchUrlContext(required(params.url), ctx.orchestrator.artifacts);
    if (method === "workspace.files") {
      const threadId = maybeString(params.thread_id);
      if (threadId) {
        const { thread } = ctx.threads.get(threadId);
        if (thread.workspace_mode === "none") return { files: [] };
        return { files: await listWorkspaceFiles(thread.cwd, maybeString(params.query)) };
      }
      if (!hasDefaultProject) return { files: [] };
      return { files: await listWorkspaceFiles(ctx.paths.project, maybeString(params.query)) };
    }
    if (method === "workspace.read_file") {
      const threadId = maybeString(params.thread_id);
      const thread = threadId ? ctx.threads.get(threadId).thread : undefined;
      if (thread?.workspace_mode === "none") throw new Error("自由对话模式未绑定工作目录");
      if (!thread && !hasDefaultProject) throw new Error("请先选择工作目录");
      const cwd = thread ? thread.cwd : ctx.paths.project;
      return readWorkspaceFile(cwd, required(params.path));
    }
    if (method === "workspace.write_file") {
      const threadId = maybeString(params.thread_id);
      const thread = threadId ? ctx.threads.get(threadId).thread : undefined;
      if (thread?.workspace_mode === "none") throw new Error("自由对话模式未绑定工作目录");
      if (!thread && !hasDefaultProject) throw new Error("请先选择工作目录");
      const cwd = thread ? thread.cwd : ctx.paths.project;
      const lineEnding = params.line_ending === "crlf" || params.line_ending === "lf" || params.line_ending === "none"
        ? params.line_ending as FileLineEnding
        : undefined;
      const result = writeWorkspaceFile(cwd, required(params.path), typeof params.content === "string" ? params.content : "", {
        ...(typeof params.expected_etag === "string" && params.expected_etag ? { expected_etag: params.expected_etag } : {}),
        ...(params.force === true ? { force: true } : {}),
        ...(lineEnding ? { line_ending: lineEnding } : {}),
      });
      ctx.log.info("workspace.write_file", { thread_id: threadId ?? null, path: result.path, size: result.size, force: params.force === true });
      if (threadId) ctx.web.emitWorkspaceChanged(threadId);
      return result;
    }
    if (method === "workspace.tree") {
      const threadId = maybeString(params.thread_id);
      if (threadId) {
        const { thread } = ctx.threads.get(threadId);
        if (thread.workspace_mode === "none") return { root: "", dir: "", entries: [] };
        return listWorkspaceTree(thread.cwd, maybeString(params.dir), maybeString(params.query));
      }
      if (!hasDefaultProject) return { root: "", dir: "", entries: [] };
      return listWorkspaceTree(ctx.paths.project, maybeString(params.dir), maybeString(params.query));
    }
    const gitHandled = await handleGitRpc(ctx, method, params);
    if (gitHandled.handled) return gitHandled.result;
    if (method === "update.check") return ctx.updater.check(Boolean(params.force));
    if (method === "doctor") return this.doctor();
    if (method === "diagnostics.logs.list") {
      const level = (params.level as LogLevel | "all" | undefined) ?? "all";
      const result = readRecentLogEntries(ctx.paths.logs, {
        runtimeDir: ctx.paths.runtime,
        level,
        query: maybeString(params.query),
        limit: typeof params.limit === "number" ? params.limit : undefined,
      });
      return { ...result, current_level: ctx.log.getLevel() };
    }
    if (method === "diagnostics.log_level.set") {
      const level = params.level as LogLevel;
      const previous = ctx.log.getLevel();
      ctx.log.setLevel(level);
      ctx.log.info("diagnostics.log_level_changed", { previous, level });
      return { level };
    }
    if (method === "diagnostics.client_error") {
      const source = String(params.source);
      const message = String(params.message).slice(0, 2000);
      const errorId = maybeString(params.error_id) ?? `ERR-${randomUUID().slice(0, 8).toUpperCase()}`;
      const recorded = this.clientErrorLimiter.allow(`${source}:${message}`);
      if (recorded) {
        ctx.log.error("ui.client_error", {
          error_id: errorId,
          source,
          message,
          ...(maybeString(params.label) ? { label: maybeString(params.label) } : {}),
          ...(maybeString(params.route) ? { route: maybeString(params.route) } : {}),
          ...(maybeString(params.stack) ? { stack: maybeString(params.stack) } : {}),
        });
      }
      return { ok: true, recorded, error_id: errorId };
    }
    if (method === "diagnostics.bundle") {
      const includeDoctor = params.include_doctor !== false;
      const doctor = includeDoctor ? await this.doctor().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })) : undefined;
      return buildDaemonDiagnosticFiles({
        logsDir: ctx.paths.logs,
        runtimeDir: ctx.paths.runtime,
        version: TOMIA_VERSION,
        buildId: ctx.buildId,
        logLevel: ctx.log.getLevel(),
        doctor,
      });
    }
    if (method === "storage.summary") {
      const hasBusy = ctx.threads.list().some((t) => t.status === "RUNNING" || t.status === "WAITING_APPROVAL" || t.status === "WAITING_INPUT");
      return inspectStorageUsage({
        db: ctx.db,
        runtimeDir: ctx.paths.runtime,
        artifactsDir: ctx.paths.artifacts,
        logsDir: ctx.paths.logs,
        statePath: ctx.paths.state,
        keepEvents: 2000,
        artifactGraceMs: 60 * 60 * 1000,
        tempGraceMs: hasBusy ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000,
      });
    }
    if (method === "storage.cleanup") {
      const hasBusy = ctx.threads.list().some((t) => t.status === "RUNNING" || t.status === "WAITING_APPROVAL" || t.status === "WAITING_INPUT");
      const tempGraceMs = hasBusy ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
      const inspectOpts = {
        db: ctx.db,
        runtimeDir: ctx.paths.runtime,
        artifactsDir: ctx.paths.artifacts,
        logsDir: ctx.paths.logs,
        statePath: ctx.paths.state,
        keepEvents: 2000,
        artifactGraceMs: 60 * 60 * 1000,
        tempGraceMs,
      };
      const before = inspectStorageUsage(inspectOpts);
      const report = runStorageMaintenance({
        db: ctx.db,
        runtimeDir: ctx.paths.runtime,
        artifactsDir: ctx.paths.artifacts,
        log: ctx.log,
        keepEvents: 2000,
        dedupMaxAgeMs: 60 * 60 * 1000,
        artifactGraceMs: 60 * 60 * 1000,
        tempMaxAgeMs: tempGraceMs,
        forceCompact: true,
      });
      const after = inspectStorageUsage(inspectOpts);
      const freedTotalBytes = Math.max(0, before.total_bytes - after.total_bytes);
      ctx.log.info("storage.cleanup.manual", {
        before_bytes: before.total_bytes,
        after_bytes: after.total_bytes,
        freed_total_bytes: freedTotalBytes,
        ...report,
      });
      return {
        report,
        before_bytes: before.total_bytes,
        after_bytes: after.total_bytes,
        freed_total_bytes: freedTotalBytes,
        summary: after,
      };
    }
    throw new Error(`Unknown RPC method: ${method}`);
  }

  private async handleLanRpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const ctx = this.ctx;
    const lan = ctx.lanAccess;
    if (!lan) throw new Error("LAN access manager is not configured");
    if (method === "lan.status") return lan.status();
    if (method === "lan.enable") {
      const cfg = lan.updateConfig({
        enabled: true,
        ...(typeof params.port === "number" ? { port: params.port } : {}),
        ...(typeof params.bind_address === "string" ? { bind_address: params.bind_address } : {}),
        ...(typeof params.display_name === "string" ? { display_name: params.display_name } : {}),
        discovery_enabled: typeof params.discovery_enabled === "boolean" ? params.discovery_enabled : true,
      });
      await ctx.web.startLan();
      if (cfg.discovery_enabled) await ctx.lanDiscovery?.start().catch((error) => ctx.log.info("lan.discovery.start_failed", { error: error instanceof Error ? error.message : String(error) }));
      else await ctx.lanDiscovery?.stop().catch(() => undefined);
      ctx.log.info("lan.enabled", { host: cfg.bind_address, port: cfg.port, discovery: cfg.discovery_enabled });
      return lan.status();
    }
    if (method === "lan.disable") {
      lan.cancelPairCode();
      lan.updateConfig({ enabled: false, discovery_enabled: false });
      await ctx.lanDiscovery?.stop().catch(() => undefined);
      await ctx.web.stopLan();
      ctx.log.info("lan.disabled");
      return lan.status();
    }
    if (method === "lan.pair_code.create") {
      return lan.createPairCode(typeof params.ttl_seconds === "number" ? params.ttl_seconds : undefined);
    }
    if (method === "lan.pair_code.cancel") {
      lan.cancelPairCode();
      return { ok: true };
    }
    if (method === "lan.devices.list") {
      return { devices: lan.listSafeDevices(ctx.web.activeLanConnectionCounts()) };
    }
    if (method === "lan.devices.revoke") {
      const deviceId = required(params.device_id);
      const ok = lan.revokeDevice(deviceId);
      if (ok) ctx.web.disconnectLanDevice(deviceId);
      return { ok };
    }
    throw new Error(`Unknown RPC method: ${method}`);
  }

  private async doctor(): Promise<Record<string, unknown>> {
    const ctx = this.ctx;
    const engines: Record<string, unknown> = {};
    for (const [name, command] of [["claude", "claude"], ["codex", "codex"], ["antigravity", resolveAgyBinary(ctx.providers.getEngineSettings().agy_binary)], ["pi", "pi"]] as const) {
      try {
        const { stdout } = await execFileAsync(command, ["--version"], { timeout: 5000 });
        engines[name] = stdout.trim();
      } catch (error) {
        engines[name] = `unavailable: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    const capabilities: Record<string, unknown> = {};
    for (const [name, adapter] of ctx.adapters) capabilities[name] = await adapter.capabilities();
    return { daemon: "ok", version: TOMIA_VERSION, project: ctx.hasDefaultProject !== false ? ctx.paths.project : "", db: ctx.paths.state, socket: ctx.paths.socket, web: ctx.web.address, engines, capabilities, pending_approvals: ctx.orchestrator.pendingApprovals().length, subprocesses: processSupervisor.activeCount(), schema_version: ctx.db.schemaVersion() };
  }
}

async function pickNativeDirectory(): Promise<{ path: string | null }> {
  if (process.platform !== "darwin") throw new Error("系统目录选择器仅在 macOS 可用");
  try {
    const { stdout } = await execFileAsync("osascript", ["-e", 'POSIX path of (choose folder with prompt "选择工作目录")'], { timeout: 180_000 });
    const raw = stdout.trim();
    const path = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
    return { path: path || null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/User canceled|用户取消|-128/.test(message)) return { path: null };
    throw error;
  }
}

function required(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Missing required string parameter");
  return value;
}

function maybeString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
