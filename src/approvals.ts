import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Database } from "./db.js";
import type { ApprovalRecord, ApprovalRule, PolicySpec, WorkerRecord } from "./types.js";
import { decideCommand, isProtected, networkDenied, redact } from "./policy.js";
import { parseDuration } from "./config.js";
import { isForbiddenWorkspacePath } from "./workspace.js";
import { normalizeGenericQuestion } from "./adapters/question-shared.js";
import { isWithinDirectory, relativeWithinDirectory } from "./platform.js";

export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
  value?: unknown;
}

export interface ApprovalHost {
  worker(workerId: string): WorkerRecord | undefined;
  enqueueLeadMessage(body: string): void;
  onPending(record: ApprovalRecord): void;
  onDecision(record: ApprovalRecord, decision: ApprovalDecision): void;
  resolveProjectRoot?(worker: WorkerRecord): string | undefined;
  matchUserRule?(detail: { command?: string; toolName?: string }, projectRoot?: string): ApprovalRule | undefined;
}

export interface NormalizedApprovalDetail {
  toolName?: string;
  input: Record<string, unknown>;
  command?: string;
  targetPaths: string[];
  isReadOnlyTool: boolean;
}

const IMAGE_LIST_TOOL_RE = /^(?:(?:mcp__tomia__|mcp:tomia:|tomia\/)?list_image_models|(?:mcp__tomia__|mcp:tomia:|tomia\/)?artifact_get)$/i;
const IMAGE_GENERATE_TOOL_RE = /^(?:mcp__tomia__|mcp:tomia:|tomia\/)?generate_image$/i;

export function isReadOnlyToolName(name: string | undefined): boolean {
  if (!name) return false;
  const trimmed = name.trim();
  return /^(Read|Glob|Grep|LS|find|ls|read|grep|WebSearch|WebFetch|webSearch|view_file|view_file_outline|view_code_item|find_by_name|grep_search|list_dir|read_url_content|search_web)$/i.test(trimmed)
    || IMAGE_LIST_TOOL_RE.test(trimmed);
}

export function isNonMutatingImageTool(name: string | undefined, input?: Record<string, unknown>): boolean {
  if (!name || !IMAGE_GENERATE_TOOL_RE.test(name.trim())) return false;
  const savePath = input?.save_path;
  return !(typeof savePath === "string" && savePath.trim().length > 0);
}

export function normalizeApprovalDetail(detail: unknown): NormalizedApprovalDetail {
  const obj = isRecord(detail) ? detail : {};
  const toolName = [obj.tool, obj.name, obj.title, obj.method, obj.kind].find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
  const input = isRecord(obj.input) ? obj.input : isRecord(obj.rawInput) ? obj.rawInput : obj;
  const rawInput = isRecord(obj.rawInput) ? obj.rawInput : undefined;
  const command = firstCommand(input.command, input.CommandLine, obj.command, rawInput?.command, rawInput?.CommandLine);
  const paths: unknown[] = [
    input.file_path, input.path, input.notebook_path,
    input.Path, input.TargetFile, input.AbsolutePath, input.DirectoryPath,
    obj.file_path, obj.path, obj.blockedPath,
    rawInput?.Path, rawInput?.TargetFile, rawInput?.AbsolutePath, rawInput?.DirectoryPath,
  ];
  if (isRecord(obj.changes)) paths.push(...Object.keys(obj.changes));
  if (Array.isArray(obj.files)) {
    for (const file of obj.files) paths.push(typeof file === "string" ? file : isRecord(file) ? file.path : undefined);
  }
  const targetPaths = [...new Set(paths.filter((value): value is string => typeof value === "string" && value.trim().length > 0).map((value) => value.trim()))];
  return { ...(toolName ? { toolName } : {}), input, ...(command ? { command } : {}), targetPaths, isReadOnlyTool: isReadOnlyToolName(toolName) };
}

export class ApprovalManager {
  private readonly waiters = new Map<string, (decision: ApprovalDecision) => void>();

  constructor(
    private readonly db: Database,
    private policy: PolicySpec,
    private readonly host: ApprovalHost,
    private readonly log: (event: string, fields?: Record<string, unknown>) => void,
  ) {}

  setPolicy(policy: PolicySpec): void {
    this.policy = policy;
  }

  async request(workerId: string, request: { requestId: string; kind: string; detail: unknown }): Promise<ApprovalDecision> {
    const worker = this.host.worker(workerId);
    if (!worker) throw new Error(`Worker not found for approval: ${workerId}`);
    const automatic = this.evaluate(worker, request);
    const normalized = normalizeApprovalDetail(request.detail);
    const logFields = { worker_id: workerId, tool: normalized.toolName ?? request.kind, permission_mode: worker.permission_mode ?? "ask" };
    if (automatic) {
      this.log("approval.auto", { ...logFields, decision: automatic.approved ? "approved" : "denied", category: request.kind });
      return automatic;
    }
    const runId = worker.run_id && worker.run_id !== "interactive" ? worker.run_id : undefined;
    const taskId = worker.task_id;
    const record: ApprovalRecord = {
      id: randomUUID(), worker_id: workerId, kind: request.kind as ApprovalRecord["kind"],
      ...(runId ? { run_id: runId } : {}), ...(taskId ? { task_id: taskId } : {}),
      request: { requestId: request.requestId, detail: safeDetail(request.kind === "question" ? normalizeGenericQuestion(request.detail) : request.detail) }, state: "PENDING", created_at: new Date().toISOString(),
    };
    this.db.commit("approval", record.id, record, "approval.pending", { approval_id: record.id, worker_id: workerId, kind: record.kind }, { worker_id: workerId, ...(runId ? { run_id: runId } : {}), ...(taskId ? { task_id: taskId } : {}) });
    this.log("approval.pending", { ...logFields, approval_id: record.id });
    this.host.onPending(record);
    const waiter = new Promise<ApprovalDecision>((resolve) => this.waiters.set(record.id, resolve));
    if (this.policy.approval.escalate_chain.includes("lead")) this.host.enqueueLeadMessage(`Approval ${record.id} needs a decision. ${JSON.stringify(record.request)}`);
    const isInteractiveQuestion = request.kind === "question" && (worker.run_id === "interactive" || worker.run_id.startsWith("fusion:")) && !worker.role.startsWith("collab:");
    if (!isInteractiveQuestion) {
      const timeout = parseDuration(this.policy.approval.human_timeout.after);
      const timer = setTimeout(() => {
        if (!this.waiters.has(record.id)) return;
        const mode = this.policy.approval.human_timeout.then;
        if (mode === "wait") return;
        this.decide(record.id, { approved: mode === "allow", reason: "Human approval timed out" }, "timeout");
      }, timeout);
      timer.unref();
    }
    return waiter;
  }

  decide(id: string, decision: ApprovalDecision, decidedBy: string): ApprovalRecord {
    const record = this.db.get<ApprovalRecord>("approval", id);
    if (!record) throw new Error(`Approval not found: ${id}`);
    if (record.state !== "PENDING") throw new Error(`Approval already decided: ${id}`);
    const updated: ApprovalRecord = {
      ...record, state: decision.approved ? "APPROVED" : "DENIED", decided_at: new Date().toISOString(), decided_by: decidedBy, decision,
    };
    this.db.commit("approval", id, updated, "approval.decided", { approval_id: id, approved: decision.approved, by: decidedBy }, { worker_id: record.worker_id, ...(record.run_id ? { run_id: record.run_id } : {}), ...(record.task_id ? { task_id: record.task_id } : {}) });
    this.log("approval.decided", { approval_id: id, approved: decision.approved, by: decidedBy });
    const resolveDecision = this.waiters.get(id);
    if (!resolveDecision) throw new Error(`Approval waiter missing: ${id}`);
    this.waiters.delete(id);
    resolveDecision(decision);
    this.host.onDecision(record, decision);
    return updated;
  }

  cancelPendingForWorker(workerId: string, reason = "Run cancelled"): number {
    let count = 0;
    for (const record of this.pending()) {
      if (record.worker_id !== workerId || !this.waiters.has(record.id)) continue;
      this.decide(record.id, { approved: false, reason }, "system");
      count++;
    }
    return count;
  }

  pending(): ApprovalRecord[] {
    return this.db.list<ApprovalRecord>("approval").filter((record) => record.state === "PENDING");
  }

  reevaluatePendingForWorker(workerId: string): number {
    const worker = this.host.worker(workerId);
    if (!worker || worker.permission_mode !== "auto") return 0;
    let resolved = 0;
    for (const record of this.pending()) {
      if (record.worker_id !== workerId) continue;
      const automatic = this.evaluate(worker, { kind: record.kind, detail: record.request.detail });
      if (automatic?.approved && this.waiters.has(record.id)) {
        this.decide(record.id, automatic, "auto_mode");
        resolved++;
      }
    }
    if (resolved > 0) this.log("approval.reevaluate", { worker_id: workerId, resolved });
    return resolved;
  }

  reevaluatePending(workerId?: string): number {
    let resolved = 0;
    for (const record of this.pending()) {
      if (record.kind === "question" || (workerId && record.worker_id !== workerId)) continue;
      const worker = this.host.worker(record.worker_id);
      if (!worker) continue;
      const automatic = this.evaluate(worker, { kind: record.kind, detail: record.request.detail });
      if (automatic && this.waiters.has(record.id)) {
        this.decide(record.id, automatic, automatic.approved ? "policy_rule" : "policy_deny");
        resolved++;
      }
    }
    if (resolved > 0) this.log("approval.reevaluate", { ...(workerId ? { worker_id: workerId } : {}), resolved });
    return resolved;
  }

  private evaluate(worker: WorkerRecord, request: { kind: string; detail: unknown }): ApprovalDecision | undefined {
    if (request.kind === "question") return undefined;
    const normalized = normalizeApprovalDetail(request.detail);
    if (worker.read_only) {
      const collab = worker.role.startsWith("collab:");
      if (normalized.command && worker.allow_verification_commands) return this.evaluateCommand(worker, normalized, "交付验证命令自动放行");
      if (!collab && isNonMutatingImageTool(normalized.toolName, normalized.input) && !normalized.command) {
        const userRule = this.matchUserRule(worker, normalized);
        if (userRule?.action === "deny") return { approved: false, reason: `Denied by user rule: ${userRule.pattern}` };
        return { approved: true, reason: "受管媒体生图不修改工作区，自动放行" };
      }
      if (normalized.isReadOnlyTool && !normalized.command) {
        for (const path of normalized.targetPaths) {
          const forbidden = isForbiddenWorkspacePath(resolve(worker.worktree, path));
          if (forbidden) return { approved: false, reason: forbidden };
        }
        return { approved: true, reason: collab ? "只读 Ensemble 角色允许只读操作" : "只读模式允许只读操作" };
      }
      return { approved: false, reason: collab ? "只读 Ensemble 角色禁止写入或修改操作" : "只读模式仅允许只读操作" };
    }
    if (normalized.command) return this.evaluateCommand(worker, normalized, "自动模式放行");
    if (normalized.targetPaths.length > 0) {
      for (const path of normalized.targetPaths) {
        const absolute = resolve(worker.worktree, path);
        const forbidden = isForbiddenWorkspacePath(absolute);
        if (forbidden) return { approved: false, reason: forbidden };
        if (!normalized.isReadOnlyTool) {
          if (!isWithinDirectory(worker.worktree, absolute)) return { approved: false, reason: "Path outside workspace" };
          const relative = relativeWithinDirectory(worker.worktree, absolute);
          if (relative && isProtected(relative, this.policy)) return { approved: false, reason: `Protected path: ${relative}` };
        }
      }
      if (normalized.isReadOnlyTool) return { approved: true, reason: "只读路径放行" };
      const userRule = this.matchUserRule(worker, normalized);
      if (userRule?.action === "deny") return { approved: false, reason: `Denied by user rule: ${userRule.pattern}` };
      if (userRule?.action === "allow") return { approved: true, reason: `Allowed by user rule: ${userRule.pattern}` };
      return { approved: true, reason: "Path inside workspace" };
    }
    if (normalized.isReadOnlyTool) return { approved: true, reason: "只读工具放行" };
    const userRule = this.matchUserRule(worker, normalized);
    if (userRule?.action === "deny") return { approved: false, reason: `Denied by user rule: ${userRule.pattern}` };
    if (userRule?.action === "allow") return { approved: true, reason: `Allowed by user rule: ${userRule.pattern}` };
    if (isNonMutatingImageTool(normalized.toolName, normalized.input)) return { approved: true, reason: "受管媒体生图自动放行" };
    if (worker.permission_mode === "auto") return { approved: true, reason: "自动模式放行" };
    return undefined;
  }

  private evaluateCommand(worker: WorkerRecord, normalized: NormalizedApprovalDetail, autoReason: string): ApprovalDecision | undefined {
    const command = normalized.command;
    if (!command) return undefined;
    const deniedHost = networkDenied(command, this.policy);
    if (deniedHost) return { approved: false, reason: `Network domain not allowed: ${deniedHost}` };
    const result = decideCommand(command, this.policy);
    if (result.category === "denied_command") return { approved: false, reason: result.reason };
    const userRule = this.matchUserRule(worker, normalized);
    if (userRule?.action === "deny") return { approved: false, reason: `Denied by user rule: ${userRule.pattern}` };
    if (result.category === "allowed_command") return { approved: true, reason: result.reason };
    if (userRule?.action === "allow") return { approved: true, reason: `Allowed by user rule: ${userRule.pattern}` };
    if (result.category === "unknown_command" && result.action !== "escalate") return { approved: result.action === "allow", reason: result.reason };
    if (worker.permission_mode === "auto") return { approved: true, reason: autoReason };
    return undefined;
  }

  private matchUserRule(worker: WorkerRecord, normalized: NormalizedApprovalDetail): ApprovalRule | undefined {
    return this.host.matchUserRule?.({
      ...(normalized.command ? { command: normalized.command } : {}),
      ...(normalized.toolName ? { toolName: normalized.toolName } : {}),
    }, this.host.resolveProjectRoot?.(worker));
  }
}

export function leadCanDecide(approval: ApprovalRecord | undefined, policy: PolicySpec): boolean {
  if (!approval || approval.kind === "question") return false;
  const command = normalizeApprovalDetail(approval.request.detail).command;
  const category = command ? decideCommand(command, policy).category : "unknown_command";
  return policy.approval.lead_may_approve.includes(category);
}

function firstCommand(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      const joined = value.join(" ").trim();
      if (joined) return joined;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeDetail(value: unknown): unknown {
  const text = redact(JSON.stringify(value ?? null));
  return JSON.parse(text) as unknown;
}
