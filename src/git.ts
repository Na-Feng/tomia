import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { processSupervisor, type ProcessBinaryResult, type ProcessCommandLimits, type ProcessCommandResult } from "./process-supervisor.js";

export type CommandResult = ProcessCommandResult;
export type CommandLimits = ProcessCommandLimits;

export const NON_INTERACTIVE_GIT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
};

const repoLocks = new Map<string, Promise<unknown>>();
const heldRepoLocks = new AsyncLocalStorage<Set<string>>();

export function runCommand(command: string, args: string[], cwd: string, env: Record<string, string> = {}, timeoutMs = 120_000, limits: CommandLimits = {}): Promise<CommandResult> {
  return processSupervisor.run(command, args, cwd, env, { ...limits, timeoutMs });
}

export function runGit(cwd: string, args: string[], options: { env?: Record<string, string>; timeoutMs?: number; limits?: CommandLimits } = {}): Promise<CommandResult> {
  const fullArgs = ["-c", "core.quotepath=false", ...args];
  return processSupervisor.run("git", fullArgs, cwd, { ...NON_INTERACTIVE_GIT_ENV, ...(options.env ?? {}) }, {
    ...(options.limits ?? {}),
    timeoutMs: options.timeoutMs ?? options.limits?.timeoutMs ?? 120_000,
  });
}

export function runGitBuffer(cwd: string, args: string[], options: { env?: Record<string, string>; timeoutMs?: number; limits?: CommandLimits } = {}): Promise<ProcessBinaryResult> {
  const fullArgs = ["-c", "core.quotepath=false", ...args];
  return processSupervisor.runBuffer("git", fullArgs, cwd, { ...NON_INTERACTIVE_GIT_ENV, ...(options.env ?? {}) }, {
    ...(options.limits ?? {}),
    timeoutMs: options.timeoutMs ?? options.limits?.timeoutMs ?? 120_000,
  });
}

export async function git(cwd: string, args: string[], env: Record<string, string> = {}, limits: CommandLimits = {}): Promise<string> {
  const result = await runGit(cwd, args, { env, limits });
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

export function literalPathspec(relPath: string): string {
  return `:(top,literal)${relPath}`;
}

export async function resolveGitCommonDir(cwd: string): Promise<string> {
  const fallback = existsSync(cwd) ? realpathSync(cwd) : resolve(cwd);
  const res = await runGit(cwd, ["rev-parse", "--git-common-dir"], { timeoutMs: 10_000 });
  if (res.code !== 0 || !res.stdout.trim()) return fallback;
  const raw = res.stdout.trim();
  const abs = isAbsolute(raw) ? raw : resolve(fallback, raw);
  return existsSync(abs) ? realpathSync(abs) : abs;
}

export async function resolveGitDir(cwd: string): Promise<string | undefined> {
  const res = await runGit(cwd, ["rev-parse", "--git-dir"], { timeoutMs: 10_000 });
  if (res.code !== 0 || !res.stdout.trim()) return undefined;
  const raw = res.stdout.trim();
  const base = existsSync(cwd) ? realpathSync(cwd) : resolve(cwd);
  const abs = isAbsolute(raw) ? raw : resolve(base, raw);
  return existsSync(abs) ? realpathSync(abs) : abs;
}

export async function withRepoGitLock<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const key = await resolveGitCommonDir(cwd);
  const held = heldRepoLocks.getStore();
  if (held?.has(key)) return fn();
  const prev = repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  const tail = prev.catch(() => undefined).then(() => gate);
  repoLocks.set(key, tail);
  await prev.catch(() => undefined);
  const nextHeld = new Set(held ?? []);
  nextHeld.add(key);
  try {
    return await heldRepoLocks.run(nextHeld, fn);
  } finally {
    release();
    if (repoLocks.get(key) === tail) repoLocks.delete(key);
  }
}

export async function isGitRepository(root: string): Promise<boolean> {
  const result = await runGit(root, ["rev-parse", "--show-toplevel"], { timeoutMs: 10_000 });
  return result.code === 0;
}

export async function currentCommit(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "HEAD"]);
}

export async function currentBranch(cwd: string): Promise<string> {
  const result = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs: 10_000 });
  if (result.code === 0) return result.stdout.trim();
  const symbolic = await runGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"], { timeoutMs: 10_000 });
  return symbolic.code === 0 ? symbolic.stdout.trim() : "";
}

export async function tryCurrentCommit(cwd: string): Promise<string | undefined> {
  const result = await runGit(cwd, ["rev-parse", "--verify", "HEAD"], { timeoutMs: 10_000 });
  if (result.code === 0) return result.stdout.trim();
  return undefined;
}

export async function resolveGitIdentityArgs(cwd: string): Promise<string[]> {
  const [nameRes, emailRes] = await Promise.all([
    runGit(cwd, ["config", "user.name"], { timeoutMs: 5_000 }),
    runGit(cwd, ["config", "user.email"], { timeoutMs: 5_000 }),
  ]);
  const hasUser = nameRes.code === 0 && Boolean(nameRes.stdout.trim()) && emailRes.code === 0 && Boolean(emailRes.stdout.trim());
  return hasUser ? [] : ["-c", "user.name=Tomia", "-c", "user.email=tomia@localhost"];
}

export async function createWorktree(root: string, path: string, branch: string, base: string): Promise<void> {
  await withRepoGitLock(root, async () => {
    mkdirSync(dirname(path), { recursive: true });
    await git(root, ["worktree", "add", "-b", branch, path, base]);
  });
}

export async function commitAll(cwd: string, message: string): Promise<string> {
  return withRepoGitLock(cwd, async () => {
    await git(cwd, ["add", "-A", "--", ".", ":!.tomia/runtime"]);
    const status = await git(cwd, ["status", "--porcelain", "--", ".", ":!.tomia/runtime"]);
    if (!status) return currentCommit(cwd);
    const identity = await resolveGitIdentityArgs(cwd);
    await git(cwd, [...identity, "commit", "-F", "-"], {}, { stdin: message });
    return currentCommit(cwd);
  });
}

export async function changedFiles(cwd: string, base: string, head: string): Promise<string[]> {
  const output = await git(cwd, ["diff", "--name-only", "-z", base, head]);
  return output ? output.split("\0").filter(Boolean) : [];
}

export async function diff(cwd: string, base: string, head: string): Promise<string> {
  return git(cwd, ["diff", "--no-ext-diff", "--unified=3", base, head]);
}

export async function removeWorktree(root: string, path: string, options: { deleteBranch?: string } = {}): Promise<void> {
  await withRepoGitLock(root, async () => {
    const result = await runGit(root, ["worktree", "remove", "--force", path]);
    if (result.code !== 0) throw new Error(`Failed to remove worktree ${path}: ${result.stderr}`);
    await git(root, ["worktree", "prune"]);
    if (options.deleteBranch) {
      await runGit(root, ["branch", "-D", options.deleteBranch]);
    }
  });
}
