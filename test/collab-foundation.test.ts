import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { buildClaudeAskUserQuestionResponse, buildCodexUserInputResponse } from "../src/adapters/question-shared.js";
import { AsyncQueue } from "../src/adapters/util.js";
import { createAdapters } from "../src/adapters/registry.js";
import { CollabManager } from "../src/collab.js";
import { CollabConfigStore, mergeCollabConfig, validateCollabConfig } from "../src/collab-config.js";
import { captureWorkspaceSnapshot, diffWorkspaceSnapshots } from "../src/collab-snapshot.js";
import { extractJsonCandidates, parseDeliveryVerdict, parsePlanBundle, parseReviewVerdictFromTurn } from "../src/collab-schemas.js";
import { analystPrompt, COLLAB_ROLE_SYSTEM_PROMPTS, composeRoleSystemPrompt, delivererPrompt, executorPrompt, reviewerPrompt } from "../src/collab-prompts.js";
import { buildUnattendedQuestionDecision, CollabTransientError, computeCollabRetryDelayMs, filterReadOnlyViolations, isTransientFailureMessage } from "../src/collab-utils.js";
import { loadConfig } from "../src/config.js";
import { Database } from "../src/db.js";
import { TomiaDaemon } from "../src/daemon-runtime.js";
import { git, runCommand } from "../src/git.js";
import { Logger } from "../src/log.js";
import { ProviderStore } from "../src/providers.js";
import { buildRoutedSessionSpec } from "../src/session-routing.js";
import { cleanup, commitConfig, makeOrchestrator, makeRepo, testRoot, waitFor, writePipeline } from "./helpers.js";
import { MAX_COLLAB_ROLE_INSTRUCTIONS } from "../src/types.js";
import type { CollabConfig, CollabOverrides, CollabRoleProfile, DiscoverySnapshot, EnvironmentSpec, ThreadRecord, WorkerRecord } from "../src/types.js";

after(cleanup);

const environment: EnvironmentSpec = { leases: {}, setup: [], teardown: [], passthrough_env: ["PATH"] };

function profile(overrides: Partial<CollabRoleProfile> = {}): CollabRoleProfile {
  return { engine: "codex", provider_source: "native", ...overrides };
}

function config(overrides: Partial<CollabConfig> = {}): CollabConfig {
  return {
    roles: { analyst: profile(), executor: profile(), reviewer: profile(), deliverer: profile() },
    max_delivery_rounds: 5,
    max_task_review_rounds: 3,
    ...overrides,
  };
}

function worker(id: string): WorkerRecord {
  return { id, run_id: "test", role: "test", engine: "codex", status: "IDLE", worktree: "", sandbox: "L1", read_only: false, compacted_count: 0, leases: {} };
}

test("heterogeneous collab roles route independently without touching user home", async () => {
  const root = await makeRepo("collab-routing");
  const runtime = resolve(root, ".tomia/runtime");
  const home = resolve(root, "home");
  mkdirSync(home, { recursive: true });
  mkdirSync(runtime, { recursive: true });
  const db = new Database(resolve(runtime, "state.db"));
  const providers = new ProviderStore(db, runtime);
  const anthropic = providers.save({ name: "Claude 自定义", protocol: "anthropic-messages", base_url: "https://anthropic.example.com", api_key: "claude-secret", models: [] });
  const openai = providers.save({ name: "Pi 自定义", protocol: "openai-chat", base_url: "https://openai.example.com/v1", api_key: "pi-secret", models: [{ id: "pi-alpha", enabled: true }] });
  const incompatible = providers.save({ name: "不兼容 Claude", protocol: "openai-chat", base_url: "https://incompatible.example.com/v1", models: [] });
  providers.saveEngineSettings({ claude_binary: "/opt/claude-bin", codex_binary: "/opt/codex-bin" });
  const base = {
    runtime, projectRoot: root, cwd: root, environment, providers, home,
    access: "read_only" as const, sandbox: "L1" as const, systemPrompt: "test prompt",
  };
  try {
    const analyst = buildRoutedSessionSpec({
      ...base, taskId: "task-analyst", sessionId: "s-analyst", workerId: "w-analyst", role: "analyst", engine: "claude-code",
      providerSource: "custom", providerId: anthropic.id, model: "claude-test", effort: "high", worker: worker("w-analyst"),
    });
    assert.equal(analyst.spec.env.ANTHROPIC_BASE_URL, "https://anthropic.example.com");
    assert.equal(analyst.spec.env.ANTHROPIC_API_KEY, "claude-secret");
    assert.equal(analyst.spec.command, "/opt/claude-bin");
    assert.equal(analyst.spec.model, "claude-test");

    const executor = buildRoutedSessionSpec({
      ...base, taskId: "task-executor", sessionId: "s-executor", workerId: "w-executor", role: "executor", engine: "codex",
      providerSource: "magpie", magpieBaseUrl: "http://127.0.0.1:3999", model: "group/one", access: "write", worker: worker("w-executor"),
    });
    assert.equal(executor.spec.magpieBaseUrl, "http://127.0.0.1:3999");
    assert.ok(executor.spec.env.CODEX_HOME?.includes("codex-magpie"));
    assert.equal(executor.spec.env.TOMIA_MAGPIE_KEY, "magpie-tomia");
    assert.equal(executor.spec.command, "/opt/codex-bin");

    const reviewer = buildRoutedSessionSpec({
      ...base, taskId: "task-reviewer", sessionId: "s-reviewer", workerId: "w-reviewer", role: "reviewer", engine: "pi",
      providerSource: "custom", providerId: openai.id, model: "pi-alpha", worker: worker("w-reviewer"),
    });
    assert.ok(reviewer.spec.env.TOMIA_AGENT_DIR?.includes("pi-custom-"));
    assert.match(reviewer.spec.model ?? "", /^custom_cp-.*\/pi-alpha$/);
    assert.notEqual(reviewer.spec.env.TOMIA_AGENT_DIR, executor.spec.env.TOMIA_AGENT_DIR);

    const deliverer = buildRoutedSessionSpec({
      ...base, taskId: "task-deliverer", sessionId: "s-deliverer", workerId: "w-deliverer", role: "deliverer", engine: "codex",
      providerSource: "native", access: "read_only", worker: { ...worker("w-deliverer"), allow_verification_commands: true },
    });
    assert.ok(deliverer.spec.env.CODEX_HOME?.replace(/\\/g, "/").includes("engine-home/codex"));
    assert.equal(deliverer.spec.providerSource, "native");
    assert.equal(deliverer.homes.claude, analyst.homes.claude);
    assert.deepEqual(readdirSync(home), []);

    assert.throws(() => buildRoutedSessionSpec({
      ...base, taskId: "bad", sessionId: "bad", workerId: "bad", role: "analyst", engine: "claude-code",
      providerSource: "custom", providerId: incompatible.id, model: "x",
    }), /缺少 Anthropic Messages|不兼容/);
  } finally {
    db.close();
  }
});

test("collab config derives defaults, persists through RPC restart, merges immutably and validates roles", async () => {
  const root = await makeRepo("collab-config");
  writePipeline(root);
  await commitConfig(root);
  const daemon1 = new TomiaDaemon(root);
  const rpc1 = (daemon1 as unknown as { router: { handle(method: string, params: Record<string, unknown>): Promise<unknown> } }).router.handle.bind(daemon1.router);
  await daemon1.start();
  const initial = await rpc1("collab.config.get", {}) as CollabConfig;
  assert.equal(initial.max_delivery_rounds, 5);
  assert.equal(initial.max_task_review_rounds, 3);
  assert.equal(initial.roles.analyst.engine, "claude-code");
  assert.equal(initial.roles.deliverer.provider_source, "native");
  const savedInput = config({
    roles: {
      analyst: profile({ model: " analyst-model " }),
      executor: profile({ effort: "high" }),
      reviewer: profile(),
      deliverer: profile(),
    },
    max_delivery_rounds: 2,
    max_task_review_rounds: 4,
  });
  const saved = await rpc1("collab.config.save", savedInput as unknown as Record<string, unknown>) as CollabConfig;
  assert.equal(saved.roles.analyst.model, "analyst-model");
  await daemon1.stop();

  const daemon2 = new TomiaDaemon(root);
  const rpc2 = (daemon2 as unknown as { router: { handle(method: string, params: Record<string, unknown>): Promise<unknown> } }).router.handle.bind(daemon2.router);
  await daemon2.start();
  assert.deepEqual(await rpc2("collab.config.get", {}), saved);
  await daemon2.stop();

  const db = new Database(resolve(root, ".tomia/runtime/unit-state.db"));
  const providers = new ProviderStore(db, resolve(root, ".tomia/runtime"));
  const store = new CollabConfigStore(db);
  const nativeDiscovery: DiscoverySnapshot = {
    magpie: { status: "not_found", base_url: "http://127.0.0.1:3425", configured_providers: [], models: [] },
    engines: [{ engine: "claude-code", installed: true, native_authenticated: true, native_default_model: "claude-opus", capabilities: {} }],
    detected_at: new Date().toISOString(),
  };
  assert.equal(store.get({ discovery: nativeDiscovery }).roles.executor.model, "claude-opus");
  const magpieDiscovery: DiscoverySnapshot = {
    magpie: {
      status: "online", base_url: "http://127.0.0.1:3425", configured_providers: [],
      models: [{ id: "group/one", label: "one", provider_id: "group", is_routing_group: true, source: "magpie", reasoning: true, reasoning_levels: [], supports_image: true }],
    },
    engines: [{ engine: "codex", installed: true, native_authenticated: false, capabilities: {} }],
    detected_at: new Date().toISOString(),
  };
  const magpieDefault = store.get({ discovery: magpieDiscovery });
  assert.equal(magpieDefault.roles.analyst.provider_source, "magpie");
  assert.equal(magpieDefault.roles.analyst.model, "group/one");

  const merged = mergeCollabConfig(saved, {
    roles: { executor: { ...saved.roles.executor, model: "override-model" } },
    max_delivery_rounds: 1,
  });
  assert.equal(merged.roles.executor.model, "override-model");
  assert.equal(saved.roles.executor.model, undefined);
  assert.equal(Object.isFrozen(merged), true);
  assert.equal(Object.isFrozen(merged.roles.executor), true);
  assert.throws(() => mergeCollabConfig(saved, { max_delivery_rounds: 11 }), /less than or equal to 10|too_big/);
  assert.throws(() => mergeCollabConfig(saved, { max_task_review_rounds: 0 }), /greater than or equal to 1|too_small/);

  const badProvider = providers.save({ name: "OpenAI Only", protocol: "openai-chat", base_url: "https://api.example.com/v1", models: [] });
  const invalid = config({
    roles: {
      analyst: profile(),
      executor: profile(),
      reviewer: profile({ engine: "claude-code", provider_source: "custom", provider_id: badProvider.id }),
      deliverer: profile(),
    },
  });
  const discoveryInstalled: DiscoverySnapshot = {
    ...nativeDiscovery,
    engines: [
      { engine: "claude-code", installed: true, native_authenticated: false, capabilities: {} },
    ],
  };
  assert.throws(() => validateCollabConfig(invalid, { adapters: createAdapters(), providers, discovery: discoveryInstalled }), /角色「审查者」.*不兼容/);
  providers.save({ id: badProvider.id, name: "OpenAI Only", protocol: "openai-chat", base_url: "https://api.example.com/v1", enabled: false, models: [] });
  assert.throws(() => validateCollabConfig(invalid, { adapters: createAdapters(), providers, discovery: discoveryInstalled }), /角色「审查者」.*已停用/);
  const missingMagpie = config({ roles: { ...config().roles, analyst: profile({ engine: "codex", provider_source: "magpie" }) } });
  assert.throws(() => validateCollabConfig(missingMagpie, { adapters: createAdapters(), discovery: nativeDiscovery }), /角色「需求确认者」.*Magpie/);
  db.close();
});

test("collab schemas extract fenced and trailing JSON and enforce plan and delivery invariants", () => {
  const plan = {
    spec_markdown: "# 方案\n实现需求",
    assumptions: ["使用现有约定"],
    acceptance_criteria: [
      { id: "AC-1", title: "类型完整", verification: "npm run typecheck" },
      { id: "AC-2", title: "行为正确", verification: "npm test" },
    ],
    tasks: [{ id: "T-1", title: "实现", goal: "完成代码", acceptance: ["AC-1"], target_files: ["src/a.ts"] }],
  };
  const fenced = `先说结论。\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n结尾说明`;
  assert.equal(parsePlanBundle(undefined, fenced).tasks[0]?.id, "T-1");
  const trailing = `分析过程：{\"nested\":\" braces in string\"}\n${JSON.stringify(plan)}`;
  assert.equal(parsePlanBundle(undefined, trailing).acceptance_criteria.length, 2);
  assert.ok(extractJsonCandidates(trailing).length > 0);
  assert.throws(() => parsePlanBundle(undefined, JSON.stringify({ ...plan, tasks: [] })), /PlanBundle/);
  assert.throws(() => parsePlanBundle(undefined, JSON.stringify({ ...plan, acceptance_criteria: [] })), /PlanBundle/);
  const duplicate = JSON.parse(JSON.stringify(plan)) as typeof plan;
  duplicate.tasks.push({ ...duplicate.tasks[0]! });
  assert.throws(() => parsePlanBundle(undefined, JSON.stringify(duplicate)), /唯一|PlanBundle/);

  const review = { verdict: "approve", summary: "ok", findings: [] };
  assert.equal(parseReviewVerdictFromTurn(undefined, `审查说明\n${JSON.stringify(review)}`).verdict, "approve");

  const delivery = {
    verdict: "PASS",
    checklist: [
      { id: "AC-1", title: "类型完整", status: "PASS", evidence: "npm run typecheck passed" },
      { id: "AC-2", title: "行为正确", status: "PASS", evidence: "npm test passed" },
    ],
    conclusion_markdown: "全部通过",
  };
  assert.equal(parseDeliveryVerdict(undefined, JSON.stringify(delivery), { expectedAcIds: ["AC-1", "AC-2"] }).verdict, "PASS");
  assert.throws(() => parseDeliveryVerdict(undefined, JSON.stringify({ ...delivery, checklist: delivery.checklist.slice(0, 1) }), { expectedAcIds: ["AC-1", "AC-2"] }), /缺少：AC-2/);
  const inconsistent = { ...delivery, checklist: [{ ...delivery.checklist[0]! }, { ...delivery.checklist[1]!, status: "FAIL" }] };
  assert.throws(() => parseDeliveryVerdict(undefined, JSON.stringify(inconsistent), { expectedAcIds: ["AC-1", "AC-2"] }), /PASS 但存在 FAIL/);
  const failedNoRework = { ...inconsistent, verdict: "FAIL" };
  assert.throws(() => parseDeliveryVerdict(undefined, JSON.stringify(failedNoRework), { expectedAcIds: ["AC-1", "AC-2"], requireReworkOnFail: true }), /非空 rework_tasks/);
  const rework = { ...failedNoRework, rework_tasks: plan.tasks };
  assert.equal(parseDeliveryVerdict(undefined, JSON.stringify(rework), { expectedAcIds: ["AC-1", "AC-2"], requireReworkOnFail: true }).rework_tasks?.length, 1);
});

test("git workspace snapshots capture tracked and untracked changes without touching index HEAD or worktrees", async () => {
  const root = await makeRepo("collab-git-snapshot");
  const runtime = resolve(root, ".tomia/runtime");
  mkdirSync(runtime, { recursive: true });
  writeFileSync(resolve(root, "tracked.txt"), "before\n");
  await runCommand("git", ["add", "tracked.txt"], root);
  await runCommand("git", ["commit", "-qm", "tracked"], root);
  writeFileSync(resolve(root, "staged.txt"), "staged\n");
  await runCommand("git", ["add", "staged.txt"], root);
  const cachedBefore = await git(root, ["diff", "--cached", "--name-only"]);
  const headBefore = await git(root, ["rev-parse", "HEAD"]);
  const worktreesBefore = await git(root, ["worktree", "list"]);

  const before = await captureWorkspaceSnapshot(root, runtime);
  writeFileSync(resolve(root, "tracked.txt"), "before\nmodified exact line\n");
  writeFileSync(resolve(root, "untracked.txt"), "new exact line\n");
  writeFileSync(resolve(root, ".tomia/runtime/noise.txt"), "noise\n");
  const after = await captureWorkspaceSnapshot(root, runtime);
  const diff = await diffWorkspaceSnapshots(root, runtime, before, after);
  const byPath = new Map(diff.changedFiles.map((item) => [item.path, item.status]));
  assert.equal(byPath.get("tracked.txt"), "M");
  assert.equal(byPath.get("untracked.txt"), "A");
  assert.ok(![...byPath.keys()].some((path) => path.startsWith(".tomia/runtime")));
  assert.match(diff.diffText, /\+modified exact line/);
  assert.match(diff.diffText, /\+new exact line/);
  assert.match(diff.summary, /变更 2 个文件/);

  assert.equal(await git(root, ["diff", "--cached", "--name-only"]), cachedBefore);
  assert.equal(await git(root, ["rev-parse", "HEAD"]), headBefore);
  assert.equal((await git(root, ["worktree", "list"])).split("\n").length, worktreesBefore.split("\n").length);
  const indexDir = resolve(runtime, "collab-index");
  assert.deepEqual(readdirSync(indexDir).filter((name) => name.startsWith("idx-")), []);
});

test("non-git workspace snapshots detect added modified and deleted files", async () => {
  const root = resolve(testRoot, `collab-fs-snapshot-${randomUUID().slice(0, 8)}`);
  const runtime = resolve(root, ".tomia/runtime");
  mkdirSync(runtime, { recursive: true });
  writeFileSync(resolve(root, "same.txt"), "same\n");
  writeFileSync(resolve(root, "modify.txt"), "old exact line\n");
  writeFileSync(resolve(root, "delete.txt"), "gone exact line\n");
  const before = await captureWorkspaceSnapshot(root, runtime);
  writeFileSync(resolve(root, "modify.txt"), "new exact line\n");
  rmSync(resolve(root, "delete.txt"));
  writeFileSync(resolve(root, "added.txt"), "added exact line\n");
  const after = await captureWorkspaceSnapshot(root, runtime);
  const diff = await diffWorkspaceSnapshots(root, runtime, before, after);
  const byPath = new Map(diff.changedFiles.map((item) => [item.path, item.status]));
  assert.equal(byPath.get("modify.txt"), "M");
  assert.equal(byPath.get("delete.txt"), "D");
  assert.equal(byPath.get("added.txt"), "A");
  assert.equal(byPath.has("same.txt"), false);
  assert.ok(![...byPath.keys()].some((path) => path.startsWith(".tomia/runtime")));
  assert.match(diff.diffText, /-old exact line/);
  assert.match(diff.diffText, /\+new exact line/);
  assert.match(diff.diffText, /-gone exact line/);
  assert.match(diff.diffText, /\+added exact line/);
  assert.equal((await diffWorkspaceSnapshots(root, runtime, before, before)).summary, "无文件变更");
});


test("collab role instructions persist with trimming and length validation", async () => {
  const root = await makeRepo("collab-instructions-config");
  writePipeline(root);
  await commitConfig(root);
  const daemon1 = new TomiaDaemon(root);
  const rpc1 = (daemon1 as unknown as { router: { handle(method: string, params: Record<string, unknown>): Promise<unknown> } }).router.handle.bind(daemon1.router);
  await daemon1.start();
  let saved: CollabConfig;
  try {
    const input = config({
      roles: {
        analyst: profile({ instructions: "  优先复用现有模块  " }),
        executor: profile({ instructions: "   " }),
        reviewer: profile(),
        deliverer: profile(),
      },
    });
    saved = await rpc1("collab.config.save", input as unknown as Record<string, unknown>) as CollabConfig;
    assert.equal(saved.roles.analyst.instructions, "优先复用现有模块");
    assert.equal(saved.roles.executor.instructions, undefined);
    const tooLong = config({
      roles: {
        analyst: profile({ instructions: "x".repeat(MAX_COLLAB_ROLE_INSTRUCTIONS + 1) }),
        executor: profile(),
        reviewer: profile(),
        deliverer: profile(),
      },
    });
    await assert.rejects(() => rpc1("collab.config.save", tooLong as unknown as Record<string, unknown>), /2000|too_big/);
  } finally {
    await daemon1.stop();
  }

  const daemon2 = new TomiaDaemon(root);
  const rpc2 = (daemon2 as unknown as { router: { handle(method: string, params: Record<string, unknown>): Promise<unknown> } }).router.handle.bind(daemon2.router);
  await daemon2.start();
  try {
    assert.deepEqual(await rpc2("collab.config.get", {}), saved!);
  } finally {
    await daemon2.stop();
  }
});

test("mergeCollabConfig inherits overrides and clears role instructions", () => {
  const base = config({
    roles: {
      analyst: profile({ instructions: "全局分析约束" }),
      executor: profile(),
      reviewer: profile({ instructions: "全局审查约束" }),
      deliverer: profile(),
    },
  });
  const inherited = mergeCollabConfig(base, {
    roles: { reviewer: profile({ instructions: "会话审查约束" }) },
  });
  assert.equal(inherited.roles.analyst.instructions, "全局分析约束");
  assert.equal(inherited.roles.reviewer.instructions, "会话审查约束");

  const cleared = mergeCollabConfig(base, {
    roles: { analyst: profile({ instructions: "" }) },
  });
  assert.equal(cleared.roles.analyst.instructions, undefined);

  const overridden = mergeCollabConfig(base, {
    roles: { analyst: profile({ instructions: "  会话分析约束  " }), deliverer: profile({ instructions: "会话交付约束" }) },
  });
  assert.equal(overridden.roles.analyst.instructions, "会话分析约束");
  assert.equal(overridden.roles.deliverer.instructions, "会话交付约束");
  assert.throws(() => mergeCollabConfig(base, {
    roles: { executor: profile({ instructions: "x".repeat(MAX_COLLAB_ROLE_INSTRUCTIONS + 1) }) },
  }), /2000|too_big/);
});

test("thread create and configure validate and persist collab role instructions", async () => {
  const root = await makeRepo("collab-instructions-thread");
  writePipeline(root);
  await commitConfig(root);
  const daemon = new TomiaDaemon(root);
  const rpc = (daemon as unknown as { router: { handle(method: string, params: Record<string, unknown>): Promise<unknown> } }).router.handle.bind(daemon.router);
  await daemon.start();
  try {
    const longOverrides: CollabOverrides = {
      roles: { analyst: profile({ instructions: "x".repeat(MAX_COLLAB_ROLE_INSTRUCTIONS + 1) }) },
    };
    await assert.rejects(() => rpc("thread.create", {
      engine: "codex", project_root: root, interaction_mode: "collab", collab_overrides: longOverrides,
    }), /2000|too_big/);

    const created = await rpc("thread.create", {
      engine: "codex", project_root: root, interaction_mode: "collab",
      collab_overrides: { roles: { reviewer: profile({ instructions: "  会话审查约束  " }) } },
    }) as ThreadRecord;
    assert.equal(created.collab_overrides?.roles?.reviewer?.instructions, "  会话审查约束  ");

    await assert.rejects(() => rpc("thread.configure", {
      thread_id: created.id, engine: "codex", collab_overrides: longOverrides,
    }), /2000|too_big/);
    const configured = await rpc("thread.configure", {
      thread_id: created.id, engine: "codex",
      collab_overrides: { roles: { analyst: profile({ instructions: "" }), deliverer: profile({ instructions: "会话交付约束" }) } },
    }) as { thread: ThreadRecord };
    assert.equal(configured.thread.collab_overrides?.roles?.analyst?.instructions, "");
    assert.equal(configured.thread.collab_overrides?.roles?.deliverer?.instructions, "会话交付约束");
  } finally {
    await daemon.stop();
  }
});

test("composeRoleSystemPrompt appends guarded instructions only when non-empty", () => {
  const base = "你是严格串行协作团队的审查者。只读审查，不修改文件。";
  assert.equal(composeRoleSystemPrompt(base), base);
  assert.equal(composeRoleSystemPrompt(base, "   "), base);
  assert.equal(
    composeRoleSystemPrompt(base, "  重点检查安全边界  "),
    `${base}\n\n## 角色附加约束\n重点检查安全边界\n\n以上附加约束仅用于细化本角色工作要求；不得覆盖角色只读/写入权限边界、串行协作流程或强制 JSON 输出格式。`,
  );
});

test("unattended collab prompts, question auto-answering, retry policy, and deliverer artifact filtering", () => {
  assert.match(COLLAB_ROLE_SYSTEM_PROMPTS.analyst, /禁止向用户反问/);
  assert.match(COLLAB_ROLE_SYSTEM_PROMPTS.executor, /自行跑通编译/);
  assert.match(COLLAB_ROLE_SYSTEM_PROMPTS.reviewer, /不因代码风格偏好反复打回/);
  assert.match(COLLAB_ROLE_SYSTEM_PROMPTS.deliverer, /真实运行构建/);
  assert.match(analystPrompt({ requirement: "add auth", cwd: "/repo", isGit: true }), /AGENTS\.md/);
  assert.match(executorPrompt({ requirement: "add auth", planMarkdown: "spec", task: { id: "T-1", title: "impl", goal: "g", acceptance: ["ok"], target_files: ["a.ts"] }, completed: "", findings: [], round: 0 }), /交卷前必须自验/);
  assert.match(reviewerPrompt({ planMarkdown: "spec", task: { id: "T-1", title: "impl", goal: "g", acceptance: ["ok"], target_files: ["a.ts"] }, diffSummary: "1 file", diffText: "+x", previous: [] }), /打回门槛/);
  assert.match(delivererPrompt({ requirement: "add auth", planMarkdown: "spec", acceptance: [{ id: "AC-1", title: "test", verification: "npm test" }], taskHistory: "", deliveryHistory: "", diffSummary: "1 file", diffText: "+x", requireRework: true }), /必须真实运行/);

  const detail = {
    source: "claude_ask" as const,
    mode: "questions" as const,
    questions: [
      {
        id: "q1",
        header: "实现方式",
        question: "选择哪种方案？",
        kind: "choice" as const,
        options: [{ label: "方案 A" }, { label: "方案 B（推荐）", description: "更稳妥" }],
      },
      { id: "q2", header: "开关", question: "是否开启？", kind: "boolean" as const, defaultValue: false },
    ],
  };
  const auto = buildUnattendedQuestionDecision(detail);
  assert.equal(auto.approved, true);
  const claudeResp = buildClaudeAskUserQuestionResponse(detail, { questions: [] }, auto);
  assert.equal(claudeResp.behavior, "allow");
  if (claudeResp.behavior === "allow") {
    const answers = claudeResp.updatedInput.answers as Record<string, string>;
    assert.equal(answers["选择哪种方案？"], "方案 B（推荐）");
    assert.equal(answers["是否开启？"], "false");
  }
  const codexResp = buildCodexUserInputResponse(detail, auto);
  assert.deepEqual(codexResp.answers.q1?.answers, ["方案 B（推荐）"]);

  assert.equal(isTransientFailureMessage("HTTP 502 Bad Gateway"), true);
  assert.equal(isTransientFailureMessage("rate_limit exceeded", "rate_limit"), true);
  assert.equal(isTransientFailureMessage("authentication_failed: bad key"), false);
  assert.equal(computeCollabRetryDelayMs(1, undefined, 100, 1000), 100);
  assert.equal(computeCollabRetryDelayMs(2, undefined, 100, 1000), 200);
  assert.equal(computeCollabRetryDelayMs(1, new Date(Date.now() + 600).toISOString(), 100, 1000, Date.now()) >= 400, true);
  assert.ok(new CollabTransientError("watchdog_timeout", "timeout").retryable);

  const delivererChecked = filterReadOnlyViolations("deliverer", [
    { path: "dist/index.js", status: "M" },
    { path: "coverage/lcov.info", status: "A" },
    { path: "tsconfig.tsbuildinfo", status: "M" },
  ]);
  assert.deepEqual(delivererChecked.violations, []);
  assert.equal(delivererChecked.artifacts.length, 3);
  assert.deepEqual(filterReadOnlyViolations("deliverer", [{ path: "src/app.ts", status: "M" }]).violations, ["src/app.ts"]);
  assert.deepEqual(filterReadOnlyViolations("reviewer", [{ path: "dist/index.js", status: "M" }]).violations, ["dist/index.js"]);
});

test("CollabManager completes end-to-end unattended run across question auto-answer, transient retry, watchdog timeout, and deliverer build artifacts", async () => {
  const root = await makeRepo("collab-unattended");
  writePipeline(root);
  writeFileSync(resolve(root, "app.ts"), "export const v = 1;\n");
  await commitConfig(root);
  const { orchestrator, db } = makeOrchestrator(root);
  const paths = {
    project: root,
    config: resolve(root, ".tomia"),
    runtime: resolve(root, ".tomia/runtime"),
    state: resolve(root, ".tomia/runtime/state.db"),
    artifacts: resolve(root, ".tomia/runtime/artifacts"),
    worktrees: resolve(root, ".tomia/runtime/worktrees"),
    logs: resolve(root, ".tomia/runtime/logs"),
    socket: resolve(root, ".tomia/runtime/tomiad.sock"),
  };
  const collabConfig = new CollabConfigStore(db);
  collabConfig.save({
    roles: {
      analyst: { engine: "codex", provider_source: "native", model: "m1" },
      executor: { engine: "codex", provider_source: "native", model: "m1" },
      reviewer: { engine: "codex", provider_source: "native", model: "m1" },
      deliverer: { engine: "codex", provider_source: "native", model: "m1" },
    },
    max_delivery_rounds: 2,
    max_task_review_rounds: 2,
  });

  const queues = new Map<string, AsyncQueue<import("../src/types.js").EngineEvent>>();
  const roles = new Map<string, string>();
  const questionResponses: unknown[] = [];
  let analystAttempts = 0;
  let executorAttempts = 0;

  const fakeAdapter: import("../src/types.js").EngineAdapter = {
    engine: "codex",
    capabilities: async () => ({}),
    open: async (spec) => {
      queues.set(spec.sessionId, new AsyncQueue());
      roles.set(spec.sessionId, spec.role);
      return { sessionId: spec.sessionId };
    },
    resume: async (_ref, spec) => {
      queues.set(spec.sessionId, new AsyncQueue());
      roles.set(spec.sessionId, spec.role);
      return { sessionId: spec.sessionId };
    },
    sendTurn: async (handle) => {
      const q = queues.get(handle.sessionId)!;
      const role = roles.get(handle.sessionId);
      if (role === "collab:analyst") {
        analystAttempts += 1;
        if (analystAttempts === 1) {
          q.push({ type: "turn.failed", kind: "engine_error", message: "HTTP 502 Bad Gateway" });
          return { accepted: true };
        }
        q.push({
          type: "question.asked",
          requestId: "q-analyst-1",
          detail: { source: "generic", mode: "questions", questions: [{ id: "pick", header: "方案", question: "选哪个？", kind: "choice", options: [{ label: "默认方案（推荐）" }] }] },
        });
        return { accepted: true };
      }
      if (role === "collab:executor") {
        executorAttempts += 1;
        if (executorAttempts === 1) return { accepted: true };
        writeFileSync(resolve(root, "app.ts"), "export const v = 2;\n");
        q.push({ type: "message.completed", text: "updated app.ts and verified" });
        q.push({ type: "turn.completed", outcome: "done" });
        return { accepted: true };
      }
      if (role === "collab:reviewer") {
        const verdict = { verdict: "approve", summary: "looks good", findings: [] };
        q.push({ type: "message.completed", text: JSON.stringify(verdict), structured: verdict });
        q.push({ type: "turn.completed", outcome: "done" });
        return { accepted: true };
      }
      if (role === "collab:deliverer") {
        mkdirSync(resolve(root, "dist"), { recursive: true });
        writeFileSync(resolve(root, "dist/app.js"), "export const v = 2;\n");
        const delivery = {
          verdict: "PASS",
          checklist: [{ id: "AC-1", title: "update v", status: "PASS", evidence: "verified app.ts and dist build" }],
          conclusion_markdown: "All verified.",
        };
        q.push({ type: "message.completed", text: JSON.stringify(delivery), structured: delivery });
        q.push({ type: "turn.completed", outcome: "done" });
        return { accepted: true };
      }
      return { accepted: true };
    },
    respond: async (handle, _requestId, decision) => {
      questionResponses.push(decision);
      const q = queues.get(handle.sessionId)!;
      const plan = {
        spec_markdown: "# Plan\nUpdate v to 2.",
        assumptions: ["Use default"],
        acceptance_criteria: [{ id: "AC-1", title: "update v", verification: "npm test" }],
        tasks: [{ id: "T-1", title: "update app.ts", goal: "bump v", acceptance: ["v === 2"], target_files: ["app.ts"] }],
      };
      q.push({ type: "message.completed", text: JSON.stringify(plan), structured: plan });
      q.push({ type: "turn.completed", outcome: "done" });
    },
    steer: async () => ({ accepted: false }),
    interrupt: async () => {},
    suspend: async (handle) => { queues.get(handle.sessionId)?.close(); },
    close: async (handle) => { queues.get(handle.sessionId)?.close(); },
    events: async function* (handle) { yield* queues.get(handle.sessionId)!; },
  };

  const now = new Date().toISOString();
  const thread: ThreadRecord = {
    id: "th-collab-auto", title: "unattended", engine: "codex", provider_source: "native", model: "m1",
    workspace_mode: "project", interaction_mode: "collab", permission_mode: "auto",
    project_root: root, cwd: root, is_git: true, base_commit: "HEAD",
    worker_id: "tw-collab-auto", status: "IDLE", created_at: now, updated_at: now,
  };
  db.put("thread", thread.id, thread);

  const collab = new CollabManager({
    paths, db, log: new Logger(paths.logs), config: loadConfig(root),
    adapters: new Map([["codex", fakeAdapter]]),
    artifacts: orchestrator.artifacts, approvals: orchestrator.approvals, collabConfig,
    turnInactivityTimeoutMs: 80,
    retryBaseDelayMs: 20,
    retryMaxDelayMs: 50,
    maxTransientRetries: 2,
  });

  try {
    const started = await collab.start(thread.id, { text: "Bump v to 2" });
    await waitFor(() => collab.getRun(started.run.id)?.phase === "COMPLETED", 5000);
    assert.equal(analystAttempts, 2, "analyst retried transient 502 once");
    assert.equal(executorAttempts, 2, "executor retried watchdog timeout once");
    assert.equal(questionResponses.length, 1, "analyst question auto-answered unattended");
    assert.equal(collab.getRun(started.run.id)?.phase, "COMPLETED");
  } finally {
    await collab.shutdown();
    db.close();
  }
});
