import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { ApprovalManager } from "../src/approvals.js";
import { defaultPolicy, loadConfigOrDefault } from "../src/config.js";
import { Database } from "../src/db.js";
import { Logger } from "../src/log.js";
import { PolicyStore } from "../src/policy-store.js";
import { hasShellCompoundSyntax, isBlanketPattern, matchApprovalRules, suggestApprovalRule } from "../src/policy-rules.js";
import { TomiaDaemon } from "../src/daemon-runtime.js";
import { TomiaClient } from "../src/rpc-client.js";
import { cleanup, commitConfig, makeRepo, testRoot, writePipeline } from "./helpers.js";
import type { ApprovalRule, PolicySpec, WorkerRecord } from "../src/types.js";

after(cleanup);

function rule(patch: Partial<ApprovalRule> & Pick<ApprovalRule, "match_kind" | "pattern">): ApprovalRule {
  return {
    id: patch.id ?? randomUUID(), scope: patch.scope ?? "global", ...(patch.project_root ? { project_root: patch.project_root } : {}),
    match_kind: patch.match_kind, pattern: patch.pattern, action: patch.action ?? "allow", enabled: patch.enabled ?? true,
    created_at: patch.created_at ?? new Date().toISOString(), ...(patch.note ? { note: patch.note } : {}),
  };
}

function worker(root: string, patch: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    id: patch.id ?? "w-policy", run_id: "interactive", role: "interactive", engine: "codex", status: "RUNNING", worktree: root,
    sandbox: "L1", read_only: false, compacted_count: 0, leases: {}, ...patch,
  };
}

function strictPolicy(): PolicySpec {
  const policy = structuredClone(defaultPolicy) as PolicySpec;
  policy.approval.unknown_command = "deny";
  return policy;
}

test("suggestApprovalRule chooses safe prefixes exact dangerous commands and tool fallback", () => {
  assert.deepEqual(suggestApprovalRule({ command: "npm   test --watch" }), { match_kind: "command_prefix", pattern: "npm test", label: "npm test *", safe_prefix: true });
  assert.deepEqual(suggestApprovalRule({ command: "ls -la" }), { match_kind: "command_prefix", pattern: "ls", label: "ls *", safe_prefix: true });
  assert.deepEqual(suggestApprovalRule({ command: "npm test -- --run" }), { match_kind: "command_prefix", pattern: "npm test", label: "npm test *", safe_prefix: true });
  assert.deepEqual(suggestApprovalRule({ command: "npm --version" }), { match_kind: "command_prefix", pattern: "npm", label: "npm *", safe_prefix: true });
  assert.deepEqual(suggestApprovalRule({ command: "npm test && echo pwned" }), { match_kind: "command_glob", pattern: "npm test && echo pwned", label: "仅此精确命令", safe_prefix: false });
  assert.deepEqual(suggestApprovalRule({ command: "rm -rf dist" }), { match_kind: "command_glob", pattern: "rm -rf dist", label: "仅此精确命令", safe_prefix: false });
  assert.deepEqual(suggestApprovalRule({ command: "git push origin main" }), { match_kind: "command_glob", pattern: "git push origin main", label: "仅此精确命令", safe_prefix: false });
  assert.deepEqual(suggestApprovalRule({ toolName: "Read" }), { match_kind: "tool", pattern: "Read", label: "工具 Read", safe_prefix: true });
  assert.equal(suggestApprovalRule({}), null);
  assert.equal(hasShellCompoundSyntax("echo a > f"), true);
  assert.equal(hasShellCompoundSyntax("bash -c 'echo x'"), true);
  assert.equal(hasShellCompoundSyntax("npm test"), false);
  assert.deepEqual(suggestApprovalRule({ command: "npm test\necho pwned" }), { match_kind: "command_glob", pattern: "npm test\necho pwned", label: "仅此精确命令", safe_prefix: false });
  assert.equal(matchApprovalRules([rule({ match_kind: "command_glob", pattern: "npm test\necho pwned" })], { command: "npm test\necho pwned" })?.action, "allow");
  assert.equal(matchApprovalRules([rule({ match_kind: "command_glob", pattern: "npm test\necho pwned" })], { command: "npm test\necho other" }), undefined);
  assert.equal(isBlanketPattern("* *"), true);
  assert.equal(isBlanketPattern("npm *"), false);
});

test("PolicyStore validates rules persists them and saves project policy yaml", () => {
  const root = resolve(testRoot, `policy-store-${randomUUID().slice(0, 8)}`);
  mkdirSync(root, { recursive: true });
  const dbPath = resolve(root, "state.db");
  const db = new Database(dbPath);
  const log = new Logger(resolve(root, "logs"));
  const store = new PolicyStore(db, root, log, strictPolicy());

  assert.throws(() => store.addRule({ scope: "global", match_kind: "command_glob", pattern: "*" }), /Blanket/);
  assert.throws(() => store.addRule({ scope: "project", match_kind: "command_prefix", pattern: "npm test" }), /project_root/);
  const blanketDeny = store.addRule({ scope: "global", match_kind: "command_glob", pattern: "*", action: "deny" });
  assert.equal(blanketDeny.action, "deny");
  store.deleteRule(blanketDeny.id);

  const npm = store.addRule({ scope: "global", match_kind: "command_prefix", pattern: "  npm   test  " });
  assert.equal(npm.pattern, "npm test");
  assert.equal(store.addRule({ scope: "global", match_kind: "command_prefix", pattern: "npm test" }).id, npm.id);
  const projectRule = store.addRule({ scope: "project", project_root: root, match_kind: "command_prefix", pattern: "pnpm build" });
  assert.equal(store.matchRule({ command: "pnpm build --watch" }, root)?.id, projectRule.id);
  assert.equal(store.matchRule({ command: "pnpm build --watch" }, resolve(root, "other")), undefined);
  assert.equal(store.matchRule({ command: "npm test --watch" }, resolve(root, "other"))?.id, npm.id);

  const disabled = store.updateRule(npm.id, { enabled: false });
  assert.equal(disabled.enabled, false);
  assert.equal(store.matchRule({ command: "npm test --watch" }, root), undefined);
  assert.equal(store.updateRule(npm.id, { enabled: true }).enabled, true);
  assert.throws(() => store.updateRule(npm.id, { pattern: "**" }), /Blanket/);

  const nextPolicy = strictPolicy();
  nextPolicy.commands.allow = ["custom-safe *"];
  nextPolicy.approval.human_timeout.after = "2m";
  store.savePolicy(nextPolicy);
  assert.equal(existsSync(resolve(root, ".tomia/policy.yaml")), true);
  assert.ok(readFileSync(resolve(root, ".tomia/policy.yaml"), "utf8").includes("custom-safe"));
  assert.deepEqual(loadConfigOrDefault(root).policy.commands.allow, ["custom-safe *"]);
  db.close();

  const reopenedDb = new Database(dbPath);
  const reopened = new PolicyStore(reopenedDb, root, log, strictPolicy());
  assert.ok(reopened.listRules().some((item) => item.id === npm.id));
  assert.equal(reopened.getSnapshot().file_exists, true);
  reopened.deleteRule(projectRule.id);
  assert.equal(reopened.listRules().some((item) => item.id === projectRule.id), false);
  reopenedDb.close();
});

test("ApprovalManager precedence keeps hard boundaries above user rules", async () => {
  const root = resolve(testRoot, `approval-precedence-${randomUUID().slice(0, 8)}`);
  mkdirSync(root, { recursive: true });
  const db = new Database(resolve(root, "approvals.db"));
  const currentWorker = worker(root);
  let rules: ApprovalRule[] = [];
  const manager = new ApprovalManager(db, strictPolicy(), {
    worker: () => currentWorker,
    enqueueLeadMessage: () => undefined,
    onPending: () => undefined,
    onDecision: () => undefined,
    resolveProjectRoot: () => root,
    matchUserRule: (detail, projectRoot) => matchApprovalRules(rules, detail, projectRoot),
  }, () => undefined);
  let request = 0;
  const evaluate = (detail: unknown) => manager.request(currentWorker.id, { requestId: `req-${++request}`, kind: "permission", detail });

  assert.equal((await evaluate({ input: { command: "git status" } })).approved, true);
  rules = [rule({ match_kind: "command_prefix", pattern: "git status", action: "deny" })];
  assert.equal((await evaluate({ input: { command: "git status" } })).approved, false);

  rules = [rule({ match_kind: "command_prefix", pattern: "sudo" })];
  assert.equal((await evaluate({ input: { command: "sudo ls" } })).approved, false);

  rules = [rule({ match_kind: "command_prefix", pattern: "git push" })];
  assert.equal((await evaluate({ input: { command: "git push origin main" } })).approved, true);

  rules = [];
  const autoManager = new ApprovalManager(db, structuredClone(defaultPolicy) as PolicySpec, {
    worker: () => worker(root, { id: "w-auto", permission_mode: "auto" }),
    enqueueLeadMessage: () => undefined,
    onPending: () => undefined,
    onDecision: () => undefined,
    resolveProjectRoot: () => root,
  }, () => undefined);
  assert.equal((await autoManager.request("w-auto", { requestId: "req-auto-push", kind: "permission", detail: { input: { command: "git push origin main" } } })).approved, true);

  rules = [rule({ match_kind: "command_prefix", pattern: "custom-safe" })];
  assert.equal((await evaluate({ input: { command: "custom-safe --flag" } })).approved, true);
  assert.equal((await evaluate({ input: { command: "custom-safe --flag && rm x" } })).approved, false);

  rules = [rule({ match_kind: "tool", pattern: "Bash" })];
  assert.equal((await evaluate({ tool: "Bash", input: { command: "other-shell --flag" } })).approved, false);

  rules = [rule({ match_kind: "command_prefix", pattern: "curl" })];
  assert.equal((await evaluate({ input: { command: "curl https://evil.example/x" } })).approved, false);

  const projectOnly = rule({ scope: "project", project_root: root, match_kind: "command_prefix", pattern: "project-safe" });
  rules = [projectOnly];
  assert.equal((await evaluate({ input: { command: "project-safe --flag" } })).approved, true);
  rules = [{ ...projectOnly, project_root: resolve(root, "other") }];
  assert.equal((await evaluate({ input: { command: "project-safe --flag" } })).approved, false);

  rules = [rule({ match_kind: "tool", pattern: "Edit" })];
  assert.equal((await evaluate({ tool: "Edit", input: { file_path: "../outside.ts" } })).approved, false);
  assert.equal((await evaluate({ tool: "Edit", input: { file_path: ".tomia/policy.yaml" } })).approved, false);
  currentWorker.read_only = true;
  assert.equal((await evaluate({ tool: "Edit", input: { file_path: "src/a.ts" } })).approved, false);
  db.close();
});

test("daemon policy RPCs save policy manage rules and remember_rule re-evaluates pending approvals", async () => {
  const root = await makeRepo("policy-daemon");
  writePipeline(root);
  const policyPath = resolve(root, ".tomia/policy.yaml");
  writeFileSync(policyPath, readFileSync(policyPath, "utf8").replace("unknown_command: deny", "unknown_command: escalate").replace("human_timeout: { after: 1s, then: deny }", "human_timeout: { after: 30m, then: deny }"));
  await commitConfig(root, "policy test config");
  const daemon = new TomiaDaemon(root);
  await daemon.start();
  const client = new TomiaClient(daemon.paths.socket);
  await client.connect();
  try {
    const initial = await client.request<{ policy: PolicySpec; file_exists: boolean; rules: ApprovalRule[] }>("policy.get");
    assert.equal(initial.file_exists, true);
    assert.equal(initial.rules.length, 0);

    const savedPolicy = structuredClone(initial.policy) as PolicySpec;
    savedPolicy.commands.allow = ["git status"];
    savedPolicy.network.allow_domains = ["registry.npmjs.org"];
    const saved = await client.request<{ policy: PolicySpec; file_exists: boolean }>("policy.save", { policy: savedPolicy });
    assert.equal(saved.file_exists, true);
    assert.deepEqual(saved.policy.commands.allow, ["git status"]);

    const added = await client.request<ApprovalRule>("policy.rules.add", { scope: "global", match_kind: "command_prefix", pattern: "rpc-safe", action: "allow" });
    assert.equal(added.pattern, "rpc-safe");
    const listed = await client.request<ApprovalRule[]>("policy.rules.list");
    assert.equal(listed.some((item) => item.id === added.id), true);
    const updated = await client.request<ApprovalRule>("policy.rules.update", { id: added.id, enabled: false });
    assert.equal(updated.enabled, false);
    const deleted = await client.request<{ ok: boolean; rules: ApprovalRule[] }>("policy.rules.delete", { id: added.id });
    assert.equal(deleted.ok, true);
    assert.equal(deleted.rules.some((item) => item.id === added.id), false);

    const pendingWorker = worker(root, { id: "rpc-worker" });
    daemon.db.put("worker", pendingWorker.id, pendingWorker);
    const firstPromise = daemon.orchestrator.approvals.request(pendingWorker.id, { requestId: "rpc-req-1", kind: "permission", detail: { input: { command: "remember-me --one" } } });
    const secondPromise = daemon.orchestrator.approvals.request(pendingWorker.id, { requestId: "rpc-req-2", kind: "permission", detail: { input: { command: "remember-me --two" } } });
    const pending = daemon.orchestrator.pendingApprovals();
    assert.equal(pending.length, 2);
    await client.request("approval.decide", {
      approval_id: pending[0]!.id,
      approved: true,
      remember_rule: { scope: "global", match_kind: "command_prefix", pattern: "remember-me" },
    });
    assert.equal((await firstPromise).approved, true);
    assert.equal((await secondPromise).approved, true);
    const secondRecord = daemon.db.get<{ decided_by?: string; state: string }>("approval", pending[1]!.id);
    assert.equal(secondRecord?.state, "APPROVED");
    assert.equal(secondRecord?.decided_by, "policy_rule");
    assert.equal(daemon.orchestrator.policyStore.listRules().some((item) => item.pattern === "remember-me"), true);

    const denyPromise = daemon.orchestrator.approvals.request(pendingWorker.id, { requestId: "rpc-req-3", kind: "permission", detail: { input: { command: "not-remembered --x" } } });
    const denyRecord = daemon.orchestrator.pendingApprovals()[0];
    assert.ok(denyRecord);
    await client.request("approval.decide", { approval_id: denyRecord.id, approved: false, reason: "路径风险太高" });
    const denyDecision = await denyPromise;
    assert.equal(denyDecision.approved, false);
    assert.equal(denyDecision.reason, "路径风险太高");
  } finally {
    client.close();
    await daemon.stop();
  }
});
