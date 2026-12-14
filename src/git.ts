import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { processSupervisor, type ProcessCommandLimits, type ProcessCommandResult } from "./process-supervisor.js";

export type CommandResult = ProcessCommandResult;
export type CommandLimits = ProcessCommandLimits;

export function runCommand(command: string, args: string[], cwd: string, env: Record<string, string> = {}, timeoutMs = 120_000, limits: CommandLimits = {}): Promise<CommandResult> {
  return processSupervisor.run(command, args, cwd, env, { ...limits, timeoutMs });
}

export async function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const result = await runCommand("git", args, cwd, env);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

export async function isGitRepository(root: string): Promise<boolean> {
  const result = await runCommand("git", ["rev-parse", "--show-toplevel"], root);
  return result.code === 0;
}

export async function currentCommit(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "HEAD"]);
}

export async function currentBranch(cwd: string): Promise<string> {
  const result = await runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  if (result.code === 0) return result.stdout.trim();
  const symbolic = await runCommand("git", ["symbolic-ref", "--short", "-q", "HEAD"], cwd);
  return symbolic.code === 0 ? symbolic.stdout.trim() : "";
}

export async function tryCurrentCommit(cwd: string): Promise<string | undefined> {
  const result = await runCommand("git", ["rev-parse", "--verify", "HEAD"], cwd);
  if (result.code === 0) return result.stdout.trim();
  return undefined;
}

export async function createWorktree(root: string, path: string, branch: string, base: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  await git(root, ["worktree", "add", "-b", branch, path, base]);
}

export async function commitAll(cwd: string, message: string): Promise<string> {
  await git(cwd, ["add", "-A"]);
  const status = await git(cwd, ["status", "--porcelain"]);
  if (!status) return currentCommit(cwd);
  await git(cwd, ["-c", "user.name=Tomia", "-c", "user.email=tomia@localhost", "commit", "-m", message]);
  return currentCommit(cwd);
}

export async function changedFiles(cwd: string, base: string, head: string): Promise<string[]> {
  const output = await git(cwd, ["diff", "--name-only", "-z", base, head]);
  return output ? output.split("\0").filter(Boolean) : [];
}

export async function diff(cwd: string, base: string, head: string): Promise<string> {
  return git(cwd, ["diff", "--no-ext-diff", "--unified=3", base, head]);
}

export async function removeWorktree(root: string, path: string): Promise<void> {
  const result = await runCommand("git", ["worktree", "remove", "--force", path], root);
  if (result.code !== 0) throw new Error(`Failed to remove worktree ${path}: ${result.stderr}`);
  await git(root, ["worktree", "prune"]);
}
