import type { ApprovalRule, ApprovalRuleMatchKind } from "./types.js";

function normalizeCommand(command: string): string {
  return command.trim().replace(/[^\S\n]+/g, " ");
}

function wildcardMatch(value: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

export function hasShellCompoundSyntax(command: string): boolean {
  return /[|;<>`]|&&|\$\(|\n/.test(command) || /^(?:bash|sh|zsh|dash)\s+-c\b/.test(command) || /^(?:eval|exec)\s+/.test(command);
}

export function matchApprovalRule(rule: ApprovalRule, detail: { command?: string; toolName?: string }, projectRoot?: string): boolean {
  if (!rule.enabled) return false;
  if (rule.scope === "project" && (!projectRoot || !rule.project_root || projectRoot !== rule.project_root)) return false;
  if (rule.match_kind === "command_prefix") {
    if (!detail.command) return false;
    const normalized = normalizeCommand(detail.command);
    if (rule.action === "allow" && hasShellCompoundSyntax(normalized)) return false;
    const pattern = normalizeCommand(rule.pattern);
    return normalized === pattern || normalized.startsWith(`${pattern} `);
  }
  if (rule.match_kind === "command_glob") {
    if (!detail.command) return false;
    const normalized = normalizeCommand(detail.command);
    if (rule.action === "allow" && hasShellCompoundSyntax(normalized) && !hasShellCompoundSyntax(rule.pattern)) return false;
    return wildcardMatch(normalized, normalizeCommand(rule.pattern));
  }
  if (!detail.toolName) return false;
  if (rule.action === "allow" && detail.command) return false;
  return wildcardMatch(detail.toolName, rule.pattern);
}

export function matchApprovalRules(rules: ApprovalRule[], detail: { command?: string; toolName?: string }, projectRoot?: string): ApprovalRule | undefined {
  return rules.find((rule) => rule.action === "deny" && matchApprovalRule(rule, detail, projectRoot))
    ?? rules.find((rule) => rule.action === "allow" && matchApprovalRule(rule, detail, projectRoot));
}

const dangerousExact = new Set(["rm", "sudo", "chmod", "chown", "dd", "mkfs", "mv", "curl", "wget", "bash", "sh", "zsh", "eval", "exec", "kill", "pkill"]);
const dangerousPairs = new Set(["git push", "git reset", "git clean"]);
const subcommandClis = new Set(["npm", "pnpm", "yarn", "npx", "git", "cargo", "go", "docker", "kubectl", "uv", "pip", "gh", "make", "tsx", "node", "python", "python3", "pytest"]);

export function suggestApprovalRule(detail: { command?: string; toolName?: string }): { match_kind: ApprovalRuleMatchKind; pattern: string; label: string; safe_prefix: boolean } | null {
  if (detail.command) {
    const normalized = normalizeCommand(detail.command);
    const tokens = normalized.split(" ").filter(Boolean);
    const first = tokens[0] ?? "";
    const pair = tokens.slice(0, 2).join(" ");
    if (!first || dangerousExact.has(first) || dangerousPairs.has(pair) || hasShellCompoundSyntax(normalized)) {
      return { match_kind: "command_glob", pattern: normalized, label: "仅此精确命令", safe_prefix: false };
    }
    if (subcommandClis.has(first) && tokens.length >= 2 && !tokens[1]!.startsWith("-") && !/[\/.]/.test(tokens[1]!)) {
      const pattern = `${first} ${tokens[1]}`;
      return { match_kind: "command_prefix", pattern, label: `${pattern} *`, safe_prefix: true };
    }
    return { match_kind: "command_prefix", pattern: first, label: `${first} *`, safe_prefix: true };
  }
  if (detail.toolName) return { match_kind: "tool", pattern: detail.toolName, label: `工具 ${detail.toolName}`, safe_prefix: true };
  return null;
}

export function isBlanketPattern(pattern: string): boolean {
  return /^[\s*]*$/.test(pattern);
}
