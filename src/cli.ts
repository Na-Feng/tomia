#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TomiaClient } from "./rpc-client.js";
import { runtimePaths } from "./paths.js";
import { loadConfig, loadTasks } from "./config.js";
import { createAdapters } from "./adapters/registry.js";
import { planRequirement, writePlannedTasks } from "./planner.js";
import { TOMIA_VERSION } from "./version.js";
import type { EventRecord, TaskBrief } from "./types.js";

const root = process.cwd();
const paths = runtimePaths(root);

async function main(): Promise<void> {
  const [command, subcommand, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h" || command === "help") { help(); return; }
  if (command === "--version" || command === "-v" || command === "-V" || command === "version") { process.stdout.write(`tomia ${TOMIA_VERSION}\n`); return; }
  if (command === "init") { init(); return; }
  if (command === "daemon") { await daemonCommand(subcommand); return; }
  if (command === "run") { await runCommand(subcommand, rest); return; }
  if (command === "task") { await taskCommand(subcommand, rest); return; }
  if (command === "worker") { await workerCommand(subcommand, rest); return; }
  if (command === "queue") { await queueCommand(subcommand, rest); return; }
  if (command === "approvals") { await approvalsCommand(rest); return; }
  if (command === "artifact") { await artifactCommand(subcommand, rest); return; }
  if (command === "doctor") { printJson(await withClient((client) => client.request("doctor"))); return; }
  throw new Error(`Unknown command: ${command}`);
}

function init(): void {
  mkdirSync(resolve(root, ".tomia/tasks"), { recursive: true });
  writeNew(".tomia/.gitignore", "runtime/\n");
  writeNew(".tomia/pipeline.yaml", `version: 1
name: standard-dev
defaults:
  budget: { max_usd: 5, max_turns: 40, max_wall_minutes: 60 }
  escalate_to: human
roles:
  coder:
    engine: claude-code
    session: per_task
    access: write
    sandbox: L1
  reviewer:
    engine: codex
    effort: high
    session: per_task
    access: read_only
    sandbox: L1
stages:
  - id: implement
    type: agent
    role: coder
    max_bounces: 0
    on: { done: gate, blocked: escalate, needs_input: escalate }
  - id: gate
    type: gate
    snapshot: commit
    checks:
      - { id: scope, builtin: diff_scope }
      - { id: protect, builtin: protected_paths }
      - { id: build, run: "npm run build", timeout: 10m }
      - { id: test, run: "npm test", timeout: 10m, flaky_retries: 1 }
      - { id: test_count, builtin: test_count_regression }
    on: { pass: review, fail: implement }
    max_bounces: 6
  - id: review
    type: agent
    role: reviewer
    output_schema: review_verdict
    block_on: [blocker, major]
    on: { approve: integrate, request_changes: implement }
    max_bounces: 3
    convergence: { repeat_finding_limit: 2, non_decreasing_rounds: 2 }
  - id: integrate
    type: integrate
    strategy: rebase_then_gate
    on: { merged: done, conflict: implement, gate_fail: implement }
    max_bounces: 2
`);
  writeNew(".tomia/policy.yaml", `commands:
  allow: ["git status", "git diff *", "git add *", "git commit *", "npm *", "pnpm *", "node *"]
  deny: ["git push *", "sudo *", "rm -rf /*", "curl * | sh *"]
network:
  allow_domains: ["registry.npmjs.org"]
paths:
  protected: [".tomia/**", ".github/**", "package.json", "package-lock.json"]
approval:
  unknown_command: escalate
  escalate_chain: [lead, human]
  human_timeout: { after: 30m, then: deny }
  lead_may_approve: [unknown_command]
`);
  writeNew(".tomia/env.yaml", `leases: {}
setup: []
teardown: []
passthrough_env: ["PATH", "HOME", "SHELL", "LANG", "NODE_ENV"]
`);
  process.stdout.write("Initialized .tomia\n");
}

async function daemonCommand(subcommand?: string): Promise<void> {
  if (subcommand === "serve") { await import("./daemon.js"); return; }
  if (subcommand === "status") {
    const result = await ping();
    process.stdout.write(result ? `running pid=${result.pid} socket=${paths.socket} web=${result.web ?? "n/a"}\n` : "not running\n");
    return;
  }
  if (subcommand === "start") {
    const running = await ping();
    if (running) { process.stdout.write(`already running pid=${running.pid}\n`); return; }
    mkdirSync(paths.runtime, { recursive: true, mode: 0o700 });
    const log = openSync(resolve(paths.runtime, "daemon.log"), "a", 0o600);
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const sourceDaemon = resolve(moduleDir, "daemon.ts");
    const compiledDaemon = resolve(moduleDir, "daemon.js");
    const entry = existsSync(sourceDaemon) ? sourceDaemon : compiledDaemon;
    const childArgs = entry === sourceDaemon ? ["--import", "tsx", entry] : [entry];
    const child = spawn(process.execPath, childArgs, { cwd: root, detached: true, stdio: ["ignore", log, log] });
    child.unref();
    closeSync(log);
    for (let attempt = 0; attempt < 100; attempt++) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      if (await ping()) { process.stdout.write(`started pid=${child.pid}\n`); return; }
    }
    throw new Error(`Daemon did not start; see ${resolve(paths.runtime, "daemon.log")}`);
  }
  if (subcommand === "stop") {
    const pidFile = resolve(paths.runtime, "tomiad.pid");
    if (!existsSync(pidFile)) throw new Error("Daemon is not running");
    const pid = Number(readFileSync(pidFile, "utf8"));
    if (!Number.isInteger(pid) || pid <= 1) throw new Error(`Invalid pid file: ${pidFile}`);
    const command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    if (!command.includes("tomia") && !command.includes("daemon.ts") && !command.includes("daemon.js")) throw new Error(`Refusing stale pid ${pid}: ${command.trim()}`);
    process.kill(pid, "SIGTERM");
    for (let attempt = 0; attempt < 100; attempt++) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      if (!existsSync(paths.socket)) { process.stdout.write("stopped\n"); return; }
    }
    throw new Error(`Daemon ${pid} did not stop`);
  }
  throw new Error(`Unknown daemon command: ${subcommand ?? ""}`);
}

async function runCommand(subcommand?: string, args: string[] = []): Promise<void> {
  if (subcommand === "start") {
    const config = loadConfig(root);
    let tasks: TaskBrief[];
    const from = flag(args, "--from");
    const taskDirectory = flag(args, "--tasks");
    if (from) {
      const plannerRole = config.pipeline.roles.planner ?? Object.values(config.pipeline.roles)[0];
      if (!plannerRole) fail("No role available for planning");
      const adapter = createAdapters().get(plannerRole.engine) ?? fail(`No adapter for ${plannerRole.engine}`);
      tasks = await planRequirement(root, config, adapter, paths, from);
      const files = writePlannedTasks(root, tasks);
      process.stdout.write(`Planned ${tasks.length} tasks:\n${files.map((file) => `  ${file}`).join("\n")}\n`);
      if (!args.includes("--confirm")) { process.stdout.write("Review the task files, then rerun with --confirm.\n"); return; }
    } else {
      tasks = loadTasks(root, taskDirectory ? resolve(root, taskDirectory) : undefined);
    }
    const run = await withClient((client) => client.request<{ id: string; integration_branch: string }>("run.create", { tasks }));
    process.stdout.write(`run=${run.id} branch=${run.integration_branch}\n`);
    if (args.includes("--watch")) await watch(run.id);
    return;
  }
  if (subcommand === "list") { printJson(await withClient((client) => client.request("run.list"))); return; }
  if (subcommand === "status" || subcommand === "watch") {
    const runId = args[0] ?? fail("Usage: tomia run status <run-id>");
    if (subcommand === "watch") { await watch(runId); return; }
    printJson(await withClient((client) => client.request("run.status", { run_id: runId })));
    return;
  }
  if (subcommand === "pause" || subcommand === "resume" || subcommand === "cancel") {
    const runId = args[0] ?? fail(`Usage: tomia run ${subcommand} <run-id>`);
    printJson(await withClient((client) => client.request(`run.${subcommand}`, { run_id: runId })));
    return;
  }
  if (subcommand === "report") {
    const runId = args[0] ?? fail("Usage: tomia run report <run-id>");
    const result = await withClient((client) => client.request<{ path: string }>("run.report", { run_id: runId }));
    process.stdout.write(`${result.path}\n`);
    return;
  }
  throw new Error(`Unknown run command: ${subcommand ?? ""}`);
}

async function watch(runId: string): Promise<void> {
  const client = new TomiaClient(paths.socket);
  await client.connect();
  client.onEvent((raw) => {
    printEvent(raw as EventRecord, runId);
  });
  const subscription = await client.request<{ events: EventRecord[] }>("events.subscribe");
  for (const event of subscription.events) printEvent(event, runId);
  const interval = setInterval(() => {
    void client.request<{ run: { status: string } }>("run.status", { run_id: runId }).then((status) => {
      if (["DONE", "CANCELLED", "PAUSED"].includes(status.run.status)) {
        process.stdout.write(`run ${status.run.status}\n`);
        clearInterval(interval);
        client.close();
      }
    });
  }, 2000);
  await new Promise<void>((resolveWait) => {
    process.once("SIGINT", () => { clearInterval(interval); client.close(); resolveWait(); });
  });
}

async function taskCommand(subcommand?: string, args: string[] = []): Promise<void> {
  if (subcommand === "list") { printJson(await withClient((client) => client.request("task.list", { run_id: args[0] }))); return; }
  if (subcommand === "show") { printJson(await withClient((client) => client.request("task.get", { task_id: args[0] ?? fail("Usage: tomia task show <task-id>") }))); return; }
  if (subcommand === "retry" || subcommand === "skip") {
    printJson(await withClient((client) => client.request(`task.${subcommand}`, { task_id: args[0] ?? fail(`Usage: tomia task ${subcommand} <task-id>`) })));
    return;
  }
  throw new Error(`Unknown task command: ${subcommand ?? ""}`);
}

async function workerCommand(subcommand?: string, args: string[] = []): Promise<void> {
  if (subcommand === "list") { printJson(await withClient((client) => client.request("worker.list", { run_id: args[0] }))); return; }
  if (subcommand === "spawn") {
    printJson(await withClient((client) => client.request("worker.spawn", { task_id: args[0] ?? fail("Usage: tomia worker spawn <task-id> <role>"), role: args[1] ?? fail("Missing role") })));
    return;
  }
  if (subcommand === "send") {
    const workerId = args[0] ?? fail("Usage: tomia worker send <worker-id> <message> [--steer|--interrupt]");
    const message = args[1] ?? fail("Missing message");
    const delivery = args.includes("--steer") ? "steer" : args.includes("--interrupt") ? "interrupt" : "queue";
    printJson(await withClient((client) => client.request("worker.send", { worker_id: workerId, message, delivery })));
    return;
  }
  if (subcommand === "interrupt" || subcommand === "archive") {
    printJson(await withClient((client) => client.request(`worker.${subcommand}`, { worker_id: args[0] ?? fail(`Usage: tomia worker ${subcommand} <worker-id>`) })));
    return;
  }
  throw new Error(`Unknown worker command: ${subcommand ?? ""}`);
}

async function queueCommand(subcommand?: string, args: string[] = []): Promise<void> {
  if (subcommand === "list") { printJson(await withClient((client) => client.request("queue.list", { worker_id: args[0] ?? fail("Usage: tomia queue list <worker-id>") }))); return; }
  if (subcommand === "cancel") { printJson(await withClient((client) => client.request("queue.cancel", { message_id: args[0] ?? fail("Usage: tomia queue cancel <message-id>") }))); return; }
  if (subcommand === "merge") {
    const workerId = args[0] ?? fail("Usage: tomia queue merge <worker-id> <message-id>...");
    printJson(await withClient((client) => client.request("queue.merge", { worker_id: workerId, message_ids: args.slice(1) })));
    return;
  }
  if (subcommand === "retry" || subcommand === "drop") {
    printJson(await withClient((client) => client.request("queue.resolve", { message_id: args[0] ?? fail(`Usage: tomia queue ${subcommand} <message-id>`), action: subcommand === "retry" ? "retry" : "drop" })));
    return;
  }
  if (subcommand === "move") {
    printJson(await withClient((client) => client.request("queue.move", { message_id: args[0] ?? fail("Usage: tomia queue move <message-id> <position>"), position: Number(args[1] ?? fail("Missing position")) })));
    return;
  }
  throw new Error(`Unknown queue command: ${subcommand ?? ""}`);
}

async function approvalsCommand(args: string[] = []): Promise<void> {
  const approve = args.indexOf("--approve");
  const deny = args.indexOf("--deny");
  if (approve >= 0 || deny >= 0) {
    const index = approve >= 0 ? approve : deny;
    const id = args[index + 1] ?? fail("Missing approval id");
    const raw = flag(args, "--value");
    let value: unknown;
    if (raw !== undefined) value = JSON.parse(raw) as unknown;
    printJson(await withClient((client) => client.request("approval.decide", { approval_id: id, approved: approve >= 0, by: "human", value })));
    return;
  }
  printJson(await withClient((client) => client.request("approval.list")));
}

async function artifactCommand(subcommand?: string, args: string[] = []): Promise<void> {
  if (subcommand !== "get") throw new Error(`Unknown artifact command: ${subcommand ?? ""}`);
  const uri = args[0] ?? fail("Usage: tomia artifact get <uri>");
  const text = await withClient((client) => client.request<string>("artifact.get", { uri, offset: Number(flag(args, "--offset") ?? 0), limit: Number(flag(args, "--limit") ?? 200) }));
  process.stdout.write(`${text}\n`);
}

async function ping(): Promise<{ pid: number; web?: string } | undefined> {
  if (!existsSync(paths.socket)) return undefined;
  const client = new TomiaClient(paths.socket);
  try {
    await client.connect();
    return await client.request<{ pid: number; web?: string }>("ping");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED" || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  } finally {
    client.close();
  }
}

async function withClient<T>(operation: (client: TomiaClient) => Promise<T>): Promise<T> {
  const client = new TomiaClient(paths.socket);
  await client.connect();
  try { return await operation(client); } finally { client.close(); }
}

function printEvent(event: EventRecord, runId: string): void {
  if (event.run_id && event.run_id !== runId) return;
  const summary = Object.keys(event.payload).length ? ` ${JSON.stringify(event.payload).slice(0, 240)}` : "";
  process.stdout.write(`${event.ts} ${event.type}${event.task_id ? ` [${event.task_id}]` : ""}${summary}\n`);
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function fail(message: string): never { throw new Error(message); }
function printJson(value: unknown): void { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }

function writeNew(relative: string, content: string): void {
  const path = resolve(root, relative);
  if (existsSync(path)) { process.stdout.write(`skip existing ${relative}\n`); return; }
  writeFileSync(path, content, { mode: 0o600, flag: "wx" });
}

function help(): void {
  process.stdout.write(`Tomia commands:
  init
  daemon start|stop|status|serve
  run start [--tasks dir] [--from requirement --confirm] [--watch]
  run list|status|watch|pause|resume|cancel|report
  task list|show|retry|skip
  worker list|spawn|send|interrupt|archive
  queue list|cancel|merge|move|retry|drop
  approvals [--approve id|--deny id]
  artifact get <uri>
  doctor
  --version
`);
}

main().catch((error) => {
  process.stderr.write(`tomia: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
