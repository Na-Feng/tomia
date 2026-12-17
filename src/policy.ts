import { homedir } from "node:os";
import { matchesGlob } from "node:path";
import type { PolicySpec } from "./types.js";

function wildcardMatch(value: string, pattern: string): boolean {
  if (!pattern.includes("*")) return value === pattern;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

export interface PolicyDecision {
  action: "allow" | "deny" | "escalate";
  reason: string;
  category: string;
}

export function decideCommand(command: string, policy: PolicySpec): PolicyDecision {
  const normalized = command.trim().replace(/\s+/g, " ");
  if (policy.commands.deny.some((pattern) => wildcardMatch(normalized, pattern))) {
    return { action: "deny", reason: `Denied by policy: ${normalized}`, category: "denied_command" };
  }
  if (policy.commands.allow.some((pattern) => wildcardMatch(normalized, pattern))) {
    return { action: "allow", reason: "Allowed by command policy", category: "allowed_command" };
  }
  return { action: policy.approval.unknown_command, reason: `Command not covered by policy: ${normalized}`, category: "unknown_command" };
}

export function networkDenied(command: string, policy: PolicySpec): string | undefined {
  const urls = [...command.matchAll(/https?:\/\/([^\s/:'"\],]+)/g)].map((match) => match[1]);
  return urls.map((host) => host ?? "").find((host) => !policy.network.allow_domains.some((allowed) => host === allowed || host.endsWith(`.${allowed}`)));
}

export function pathsOverlap(left: string[], right: string[]): boolean {
  return left.some((a) => right.some((b) => a === b || matchesGlob(a, b) || matchesGlob(b, a)));
}

export function pathAllowed(file: string, scope: string[]): boolean {
  return scope.some((pattern) => matchesGlob(file, pattern) || matchesGlob(file, `${pattern.replace(/\/$/, "")}/**`));
}

export function isProtected(file: string, policy: PolicySpec): boolean {
  return policy.paths.protected.some((pattern) => matchesGlob(file, pattern.split("#")[0] ?? pattern));
}

const dynamicSecrets = new Set<string>();

export function setRedactedSecrets(secrets: string[]): void {
  dynamicSecrets.clear();
  for (const secret of secrets) if (secret.length >= 4) dynamicSecrets.add(secret);
}

export function redact(text: string, extraSecrets: string[] = []): string {
  let output = text;
  for (const secret of dynamicSecrets) output = output.split(secret).join("[REDACTED]");
  for (const secret of extraSecrets) if (secret.length >= 4) output = output.split(secret).join("[REDACTED]");
  output = output.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]");
  output = output.replace(/(Authorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/-]+/gi, "$1[REDACTED]");
  output = output.replace(/(x-tomia-token\s*[:=]\s*["']?)[^\s,"'&]+/gi, "$1[REDACTED]");
  output = output.replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s,"'&]{8,}/gi, "$1[REDACTED]");
  return output;
}

export function redactDiagnosticText(text: string, homeDir = homedir()): string {
  let output = redact(text);
  if (homeDir && homeDir.length >= 4) {
    const variants = new Set([homeDir, homeDir.replace(/\\/g, "/"), homeDir.replace(/\\/g, "\\\\")]);
    for (const variant of variants) {
      if (variant.length >= 4) output = output.split(variant).join("~");
    }
  }
  return output;
}
