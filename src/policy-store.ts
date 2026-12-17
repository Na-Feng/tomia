import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { stringify } from "yaml";
import type { Database } from "./db.js";
import type { Logger } from "./log.js";
import { parseDuration, policySchema } from "./config.js";
import { isBlanketPattern, matchApprovalRules } from "./policy-rules.js";
import type { ApprovalRule, ApprovalRuleMatchKind, ApprovalRuleScope, PolicySpec } from "./types.js";

export class PolicyStore {
  private policy: PolicySpec;

  constructor(
    private readonly db: Database,
    private readonly projectRoot: string,
    private readonly log: Logger,
    initialPolicy: PolicySpec,
    private readonly policyFileOverride?: string,
  ) {
    this.policy = structuredClone(initialPolicy) as PolicySpec;
  }

  getPolicy(): PolicySpec {
    return this.policy;
  }

  getSnapshot(): { policy: PolicySpec; file_exists: boolean; rules: ApprovalRule[] } {
    return { policy: this.getPolicy(), file_exists: existsSync(this.policyFile()), rules: this.listRules() };
  }

  savePolicy(next: unknown): PolicySpec {
    const parsed = policySchema.parse(next) as PolicySpec;
    parseDuration(parsed.approval.human_timeout.after);
    const target = this.policyFile();
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, stringify(parsed), { mode: 0o600 });
    this.policy = parsed;
    this.log.info("policy.saved", { project_root: this.projectRoot });
    return this.getPolicy();
  }

  listRules(projectRoot?: string): ApprovalRule[] {
    const rules = this.db.list<ApprovalRule>("policy_rule");
    return projectRoot ? rules.filter((rule) => rule.scope === "global" || rule.project_root === projectRoot) : rules;
  }

  addRule(input: { scope: ApprovalRuleScope; project_root?: string; match_kind: ApprovalRuleMatchKind; pattern: string; action?: "allow" | "deny"; note?: string; enabled?: boolean }): ApprovalRule {
    const pattern = input.pattern.trim().replace(/[^\S\n]+/g, " ");
    const action = input.action ?? "allow";
    if (!pattern) throw new Error("Rule pattern is required");
    if (action !== "deny" && isBlanketPattern(pattern)) throw new Error("Blanket wildcard rules are not allowed");
    if (input.scope === "project" && !input.project_root) throw new Error("Project-scoped rules require project_root");
    const existing = this.db.list<ApprovalRule>("policy_rule").find((rule) => rule.scope === input.scope && rule.project_root === input.project_root && rule.match_kind === input.match_kind && rule.pattern === pattern && rule.action === action);
    if (existing) {
      if (existing.enabled) return existing;
      return this.updateRule(existing.id, { enabled: true });
    }
    const rule: ApprovalRule = {
      id: randomUUID(), scope: input.scope, ...(input.project_root ? { project_root: input.project_root } : {}),
      match_kind: input.match_kind, pattern, action, enabled: input.enabled ?? true, created_at: new Date().toISOString(),
      ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    };
    this.db.commit("policy_rule", rule.id, rule, "policy.rule.added", { rule_id: rule.id, action: rule.action, scope: rule.scope, match_kind: rule.match_kind });
    this.log.info("policy.rule.added", { rule_id: rule.id, action: rule.action, scope: rule.scope, match_kind: rule.match_kind });
    return rule;
  }

  updateRule(id: string, patch: Partial<Pick<ApprovalRule, "enabled" | "pattern" | "note" | "action" | "scope" | "project_root" | "match_kind">>): ApprovalRule {
    const current = this.db.get<ApprovalRule>("policy_rule", id);
    if (!current) throw new Error(`Policy rule not found: ${id}`);
    const next: ApprovalRule = { ...current, ...patch, id: current.id, created_at: current.created_at };
    next.pattern = next.pattern.trim().replace(/[^\S\n]+/g, " ");
    if (!next.pattern) throw new Error("Rule pattern is required");
    if (next.action !== "deny" && isBlanketPattern(next.pattern)) throw new Error("Blanket wildcard rules are not allowed");
    if (next.scope === "project" && !next.project_root) throw new Error("Project-scoped rules require project_root");
    if (next.scope === "global") delete next.project_root;
    if (next.note !== undefined && !next.note.trim()) delete next.note;
    this.db.commit("policy_rule", id, next, "policy.rule.updated", { rule_id: id, action: next.action, scope: next.scope, enabled: next.enabled });
    this.log.info("policy.rule.updated", { rule_id: id, action: next.action, scope: next.scope, enabled: next.enabled });
    return next;
  }

  deleteRule(id: string): void {
    const current = this.db.get<ApprovalRule>("policy_rule", id);
    if (!current) throw new Error(`Policy rule not found: ${id}`);
    this.db.transaction(() => {
      this.db.delete("policy_rule", id);
      this.db.append("policy.rule.deleted", { rule_id: id, action: current.action, scope: current.scope });
    });
    this.log.info("policy.rule.deleted", { rule_id: id });
  }

  matchRule(detail: { command?: string; toolName?: string }, projectRoot?: string): ApprovalRule | undefined {
    return matchApprovalRules(this.listRules(projectRoot), detail, projectRoot);
  }

  private policyFile(): string {
    return this.policyFileOverride ?? resolve(this.projectRoot, ".tomia/policy.yaml");
  }
}
