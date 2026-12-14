import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { git, runCommand } from "./git.js";
import { redact } from "./policy.js";

export type IntegrationResult =
  | { status: "merged"; commit: string }
  | { status: "conflict"; output: string }
  | { status: "gate_failed"; output: string };

export async function integrateBranch(root: string, branch: string, target: string, gate: (checkout: string, targetCommit: string) => Promise<{ passed: boolean; output: string }>): Promise<IntegrationResult> {
  const checkout = resolve(root, ".tomia/runtime/integration", randomUUID());
  await runCommand("git", ["worktree", "add", "--detach", checkout, branch], root);
  const targetCommit = await git(root, ["rev-parse", target]);
  try {
    await git(checkout, ["-c", "user.name=Tomia", "-c", "user.email=tomia@localhost", "rebase", target]);
    const result = await gate(checkout, targetCommit);
    if (!result.passed) return { status: "gate_failed", output: redact(result.output).slice(-12_000) };
    const commit = await git(checkout, ["rev-parse", "HEAD"]);
    await git(root, ["branch", "-f", target, commit]);
    return { status: "merged", commit };
  } catch (error) {
    const conflicts = await runCommand("git", ["status", "--porcelain"], checkout);
    await runCommand("git", ["rebase", "--abort"], checkout);
    return { status: "conflict", output: `${error instanceof Error ? error.message : String(error)}\n${conflicts.stdout}` };
  } finally {
    await runCommand("git", ["worktree", "remove", "--force", checkout], root);
  }
}
