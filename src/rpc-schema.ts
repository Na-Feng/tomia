import { z } from "zod";

export interface RpcIssue {
  path: string;
  message: string;
}

export class RpcValidationError extends Error {
  readonly code = -32602;
  readonly issues: RpcIssue[];
  constructor(readonly method: string, issues: RpcIssue[]) {
    super(`Invalid params for ${method}`);
    this.name = "RpcValidationError";
    this.issues = issues;
  }
}

export interface RpcErrorPayload {
  code: number;
  message: string;
  data?: unknown;
}

export function toRpcError(error: unknown): RpcErrorPayload {
  if (error instanceof RpcValidationError) return { code: error.code, message: error.message, data: { issues: error.issues } };
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "number" ? error.code : -32000;
  const data = typeof error === "object" && error !== null && "data" in error ? error.data : undefined;
  return data !== undefined
    ? { code, message: error instanceof Error ? error.message : String(error), data }
    : { code, message: error instanceof Error ? error.message : String(error) };
}

const id = z.string().min(1);
const text = z.string();
const loose = z.record(z.string(), z.unknown());
const engine = z.enum(["claude-code", "codex", "antigravity", "pi", "acp"]);
const providerSource = z.enum(["native", "magpie", "custom"]);
const providerProtocol = z.enum(["anthropic-messages", "openai-responses", "openai-chat"]);
const interaction = z.enum(["code", "fusion", "collab"]);
const permission = z.enum(["ask", "auto"]);
const delivery = z.enum(["queue", "steer", "interrupt"]);

const hunkPatch = z.object({ path: id, hunk_index: z.number().int().min(0), diff_hash: id, ignore_whitespace: z.boolean().optional() });

const schemas: Record<string, z.ZodType> = {
  "approval.list": z.object({}),
  "bootstrap": z.object({}),
  "collab.config.get": z.object({}),
  "collab.get": z.object({ run_id: z.string().optional(), thread_id: z.string().optional() }),
  "context.git_sources": z.object({ thread_id: id.optional() }),
  "context.git_attach": z.object({ thread_id: id.optional(), kind: z.enum(["staged", "unstaged", "commit"]).optional(), ref: z.string().optional() }),
  "doctor": z.object({}),
  "diagnostics.logs.list": z.object({ level: z.enum(["all", "debug", "info", "warn", "error"]).optional(), query: z.string().max(200).optional(), limit: z.number().int().min(1).max(1000).optional() }),
  "diagnostics.log_level.set": z.object({ level: z.enum(["debug", "info", "warn", "error"]) }),
  "diagnostics.client_error": z.object({
    source: z.enum(["error_boundary", "window_error", "unhandled_rejection"]),
    message: z.string().min(1).max(2000),
    stack: z.string().max(4000).optional(),
    label: z.string().max(120).optional(),
    route: z.string().max(200).optional(),
    error_id: z.string().max(64).optional(),
  }),
  "diagnostics.bundle": z.object({ include_doctor: z.boolean().optional() }),
  "storage.summary": z.object({}),
  "storage.cleanup": z.object({}),
  "events.subscribe": z.object({ since: z.number().optional() }),
  "fs.browse": z.object({ path: z.string().optional(), show_hidden: z.boolean().optional() }),
  "fs.pick": z.object({}),
  "fusion.config.get": z.object({}),
  "fusion.sidekick.reset": z.object({ thread_id: id }),
  "pipeline.config.save": z.object({ pipeline: loose }),
  "pipeline.config.get": z.object({}),
  "assistant.list": z.object({}),
  "pipeline.init": z.object({ project_root: z.string().optional() }),
  "pipeline.plan.cancel": z.object({}),
  "pipeline.status": z.object({ project_root: z.string().optional() }),
  "pipeline.tasks.list": z.object({}),
  "policy.get": z.object({}),
  "policy.rules.list": z.object({ project_root: z.string().optional() }),
  "policy.rules.add": z.object({ scope: z.enum(["global", "project"]).optional(), project_root: z.string().optional(), match_kind: id, pattern: id, action: z.enum(["allow", "deny"]).optional(), note: z.string().optional(), enabled: z.boolean().optional() }),
  "policy.rules.update": z.object({ id, enabled: z.boolean().optional(), pattern: z.string().optional(), note: z.string().optional(), action: z.enum(["allow", "deny"]).optional(), scope: z.enum(["global", "project"]).optional(), project_root: z.string().optional(), match_kind: z.string().optional() }),
  "policy.rules.delete": z.object({ id }),
  "policy.save": z.object({ policy: loose.optional() }).catchall(z.unknown()),
  "project.list": z.object({}),
  "project.open": z.object({ root: z.string().optional() }),
  "providers.discover": z.object({ force_refresh: z.boolean().optional() }),
  "providers.fetch_models": loose,
  "providers.list": z.object({}),
  "providers.presets": z.object({}),
  "providers.test": loose,
  "run.list": z.object({}),
  "run.start_from_tasks": z.object({ integration_branch: z.string().optional() }),
  "settings.engines.get": z.object({}),
  "skills.list": z.object({ thread_id: id.optional(), force: z.boolean().optional() }),
  "task.list": z.object({ run_id: id.optional() }),
  "thread.export": z.object({ thread_id: id, format: z.literal("json").optional(), include_thinking: z.boolean().optional(), include_tools: z.boolean().optional() }),
  "thread.list": z.object({ include_archived: z.boolean().optional() }),
  "thread.search": z.object({ query: z.string().optional(), include_archived: z.boolean().optional(), limit: z.number().optional() }),
  "thread.switch_and_retry": z.object({ thread_id: id, engine, provider_source: providerSource.optional(), provider_id: z.string().optional(), magpie_base_url: z.string().optional(), model: z.string().optional(), effort: z.string().optional(), interaction_mode: interaction.optional(), permission_mode: permission.optional() }),
  "update.check": z.object({ force: z.boolean().optional() }),
  "worker.list": z.object({ run_id: id.optional() }),
  "workspace.changes": z.object({ thread_id: id.optional() }),
  "workspace.diff": z.object({ thread_id: id.optional(), file: z.string().optional(), source: z.enum(["staged", "unstaged", "branch", "auto"]).optional(), base_ref: z.string().optional(), ignore_whitespace: z.boolean().optional() }),
  "workspace.branch_diff": z.object({ thread_id: id.optional(), base_ref: z.string().optional(), file: z.string().optional(), ignore_whitespace: z.boolean().optional() }),
  "workspace.image_diff": z.object({ thread_id: id.optional(), path: id, old_path: z.string().optional(), source: z.enum(["staged", "unstaged", "branch", "commit"]).optional(), base_ref: z.string().optional(), commit: z.string().optional() }),
  "workspace.branches": z.object({ thread_id: id.optional() }),
  "workspace.stash_list": z.object({ thread_id: id.optional() }),
  "workspace.worktrees": z.object({ thread_id: id.optional() }),
  "workspace.generate_commit_message": z.object({ thread_id: id.optional() }),
  "thread.turn_snapshots": z.object({ thread_id: id }),
  "workspace.files": z.object({ thread_id: id.optional(), query: z.string().optional() }),
  "workspace.tree": z.object({ thread_id: id.optional(), dir: z.string().optional(), query: z.string().optional() }),
  "workspace.commits": z.object({ thread_id: id.optional(), limit: z.number().int().min(1).max(100).optional(), skip: z.number().int().min(0).optional() }),
  "workspace.commit_diff": z.object({ thread_id: id.optional(), hash: id, file: z.string().optional() }),
  "workspace.inspect": z.object({ path: id }),
  "workspace.recent": z.object({}),
  "workspace.recent.remove": z.object({ path: id }),
  "ping": z.object({}),
  "daemon.shutdown": z.object({}),
  "lan.status": z.object({}),
  "lan.enable": z.object({ port: z.number().int().min(1024).max(65535).optional(), bind_address: z.string().max(100).optional(), display_name: z.string().trim().min(1).max(64).optional(), discovery_enabled: z.boolean().optional(), idempotency_key: z.string().optional() }),
  "lan.disable": z.object({ idempotency_key: z.string().optional() }),
  "lan.pair_code.create": z.object({ ttl_seconds: z.number().int().min(60).max(600).optional() }),
  "lan.pair_code.cancel": z.object({ idempotency_key: z.string().optional() }),
  "lan.devices.list": z.object({}),
  "lan.devices.revoke": z.object({ device_id: id, idempotency_key: z.string().optional() }),

  "pipeline.tasks.save": z.object({ tasks: z.array(z.unknown()), replace_all: z.boolean().optional() }),
  "pipeline.tasks.delete": z.object({ id }),
  "pipeline.plan": z.object({ requirement: id, role_override: loose.optional() }),
  "run.create": z.object({ tasks: z.array(z.unknown()).min(1), save_to_disk: z.boolean().optional(), integration_branch: z.string().optional() }),
  "run.get": z.object({ run_id: id }),
  "run.status": z.object({ run_id: id }),
  "run.pause": z.object({ run_id: id }),
  "run.resume": z.object({ run_id: id }),
  "run.cancel": z.object({ run_id: id }),
  "run.report": z.object({ run_id: id }),
  "run.detail": z.object({ run_id: id }),
  "run.diff": z.object({ run_id: id, file: z.string().optional() }),
  "run.merge": z.object({ run_id: id, mode: z.enum(["ff-only", "auto"]).optional() }),
  "run.report.get": z.object({ run_id: id }),
  "task.get": z.object({ task_id: id }),
  "task.retry": z.object({ task_id: id }),
  "task.skip": z.object({ task_id: id }),
  "task.detail": z.object({ task_id: id, since_item_seq: z.number().optional() }),
  "task.handoff_thread": z.object({ task_id: id }),
  "worker.spawn": z.object({ task_id: id, role: id }),
  "worker.send": z.object({ worker_id: id, message: z.string(), delivery: delivery.optional() }),
  "worker.interrupt": z.object({ worker_id: id }),
  "worker.archive": z.object({ worker_id: id }),
  "queue.list": z.object({ worker_id: id }),
  "queue.update": z.object({ message_id: id, version: z.number(), body: text }),
  "queue.cancel": z.object({ message_id: id }),
  "queue.merge": z.object({ worker_id: id, message_ids: z.array(z.string()).min(1) }),
  "queue.resolve": z.object({ message_id: id, action: z.enum(["retry", "drop"]).optional() }),
  "queue.move": z.object({ message_id: id, position: z.number() }),
  "approval.decide": z.object({ approval_id: id, approved: z.boolean(), by: z.string().optional(), reason: z.string().optional(), value: z.unknown().optional(), remember_rule: loose.optional() }),
  "note.add": z.object({ task_id: id, body: text }),
  "artifact.get": z.object({ uri: id, offset: z.number().optional(), limit: z.number().optional(), grep: z.string().optional() }),
  "providers.save": z.object({ id: z.string().optional(), name: id, preset: z.string().optional(), enabled: z.boolean().optional(), protocol: providerProtocol, base_url: id, anthropic_base_url: z.string().optional(), headers: loose.optional(), models: z.array(z.unknown()).optional(), api_key: z.string().optional(), clear_key: z.boolean().optional() }),
  "providers.delete": z.object({ id }),
  "settings.engines.save": loose,
  "thread.create": z.object({ engine: engine.optional(), provider_source: providerSource.optional(), provider_id: z.string().optional(), magpie_base_url: z.string().optional(), model: z.string().optional(), effort: z.string().optional(), project_root: z.string().optional(), workspace_mode: z.enum(["project", "worktree", "none"]).optional(), title: z.string().optional(), interaction_mode: interaction.optional(), permission_mode: permission.optional(), collab_overrides: loose.optional(), fusion_overrides: loose.optional() }),
  "thread.get": z.object({ thread_id: id }),
  "thread.rename": z.object({ thread_id: id, title: id }),
  "thread.configure": z.object({ thread_id: id, engine, provider_source: providerSource.optional(), provider_id: z.string().optional(), magpie_base_url: z.string().optional(), model: z.string().optional(), effort: z.string().optional(), interaction_mode: interaction.optional(), permission_mode: permission.optional(), collab_overrides: loose.optional(), fusion_overrides: loose.optional() }),
  "thread.set_permission": z.object({ thread_id: id, mode: permission }),
  "thread.queue.cancel": z.object({ thread_id: id, message_id: id }),
  "thread.queue.promote": z.object({ thread_id: id, message_id: id }),
  "thread.queue.resume": z.object({ thread_id: id }),
  "thread.fork": z.object({ thread_id: id, up_to_seq: z.number().optional(), engine: engine.optional() }),
  "thread.restore": z.object({ thread_id: id }),
  "thread.restore_batch": z.object({ thread_ids: z.array(id).min(1).max(200) }),
  "thread.delete": z.object({ thread_id: id }),
  "thread.delete_batch": z.object({ thread_ids: z.array(id).min(1).max(200) }),
  "thread.purge_archived": z.object({}),
  "thread.archive": z.object({ thread_id: id }),
  "thread.archive_batch": z.object({ thread_ids: z.array(id).min(1).max(200) }),
  "thread.compact": z.object({ thread_id: id, focus: z.string().optional() }),
  "thread.handoff": z.object({ thread_id: id, focus: z.string().optional(), engine: engine.optional() }),
  "thread.send": z.object({ thread_id: id, text: z.string().optional(), delivery: delivery.optional(), images: z.array(z.unknown()).optional(), attachments: z.array(z.unknown()).optional(), assistants: z.array(id).min(1).max(5).optional() }),
  "thread.interrupt": z.object({ thread_id: id }),
  "collab.start": z.object({ thread_id: id, text: z.string().optional(), images: z.array(z.unknown()).optional(), overrides: loose.optional() }),
  "collab.stop": z.object({ thread_id: id }),
  "collab.resume": z.object({ thread_id: id }),
  "collab.config.save": loose,
  "fusion.config.save": loose,
  "context.fetch_url": z.object({ url: id }),
  "workspace.read_file": z.object({ thread_id: z.string().optional(), path: id }),
  "workspace.write_file": z.object({ thread_id: id.optional(), path: id, content: text, expected_etag: z.string().optional(), force: z.boolean().optional(), line_ending: z.enum(["crlf", "lf", "none"]).optional() }),
  "workspace.merge": z.object({ thread_id: id, keep_conflict: z.boolean().optional() }),
  "workspace.merge_abort": z.object({ thread_id: id.optional() }),
  "workspace.stage": z.object({ thread_id: id.optional(), paths: z.array(id).max(500).optional(), all: z.boolean().optional(), hunk: hunkPatch.optional() }),
  "workspace.unstage": z.object({ thread_id: id.optional(), paths: z.array(id).max(500).optional(), all: z.boolean().optional(), hunk: hunkPatch.optional() }),
  "workspace.discard": z.object({ thread_id: id.optional(), path: id.optional(), paths: z.array(id).max(500).optional(), all: z.boolean().optional(), unstaged_only: z.boolean().optional(), hunk: hunkPatch.optional() }).refine((v) => Boolean(v.path || v.paths?.length || v.all || v.hunk), { message: "path, paths, all, or hunk required" }),
  "workspace.commit": z.object({ thread_id: id.optional(), message: id.max(4000), files: z.array(id).max(500).optional(), include_unstaged: z.boolean().optional() }),
  "workspace.branch_create": z.object({ thread_id: id.optional(), name: id.max(200), start_point: z.string().max(200).optional(), checkout: z.boolean().optional() }),
  "workspace.branch_checkout": z.object({ thread_id: id.optional(), name: id.max(200) }),
  "workspace.branch_delete": z.object({ thread_id: id.optional(), name: id.max(200), force: z.boolean().optional() }),
  "workspace.fetch": z.object({ thread_id: id.optional(), remote: z.string().max(200).optional() }),
  "workspace.pull": z.object({ thread_id: id.optional(), rebase: z.boolean().optional() }),
  "workspace.push": z.object({ thread_id: id.optional(), remote: z.string().max(200).optional(), set_upstream: z.boolean().optional(), confirm_force: z.object({ remote_ref: id.max(250), expected_oid: id.max(64) }).optional() }),
  "workspace.stash_push": z.object({ thread_id: id.optional(), message: z.string().max(500).optional(), include_untracked: z.boolean().optional() }),
  "workspace.stash_apply": z.object({ thread_id: id.optional(), ref: id }),
  "workspace.stash_pop": z.object({ thread_id: id.optional(), ref: id }),
  "workspace.stash_drop": z.object({ thread_id: id.optional(), ref: id }),
  "workspace.worktree_prune": z.object({ thread_id: id.optional(), paths: z.array(id).max(200).optional(), prune_orphans: z.boolean().optional() }),
  "thread.rewind_turn_changes": z.object({ snapshot_id: id, action: z.enum(["undo", "redo"]).optional() }),
  "assistant.save": z.object({
    id: z.string().optional(),
    name: z.string().trim().min(1).max(24),
    avatar: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("preset"), key: z.string().min(1) }),
      z.object({ kind: z.literal("emoji"), value: z.string().min(1), tone: z.enum(["blue", "green", "amber", "rose", "violet", "slate"]) }),
      z.object({ kind: z.literal("image"), artifact_uri: z.string().min(1) }),
    ]),
    description: z.string().max(200).optional(),
    profile: z.object({ engine, provider_source: providerSource, provider_id: z.string().optional(), magpie_base_url: z.string().optional(), model: z.string().optional(), effort: z.string().optional() }),
    system_prompt: z.string().max(8000).optional(),
    access: z.enum(["write", "read_only"]),
    enabled: z.boolean().optional(),
  }),
  "assistant.delete": z.object({ id }),
  "assistant.duplicate": z.object({ id }),
  "assistant.run.interrupt": z.object({ thread_id: id, run_id: z.string().optional() }),
  "assistant.run.continue": z.object({ thread_id: id, dispatch_id: id }),
  "assistant.session.reset": z.object({ thread_id: id, assistant_id: id }),
};

export function validateRpcParams(method: string, params: Record<string, unknown>): void {
  const schema = schemas[method];
  if (!schema) return;
  const result = schema.safeParse(params);
  if (result.success) return;
  throw new RpcValidationError(method, result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })));
}
