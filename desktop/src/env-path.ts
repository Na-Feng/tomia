import { execFileSync } from "node:child_process";

export type ShellEnvExecutor = (shell: string, args: string[], timeoutMs: number) => string;

export function parseNullSeparatedEnv(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const separator = entry.indexOf("=");
    if (separator <= 0) continue;
    env[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return env;
}

export function mergeUniquePath(primary: string | undefined, extras: string[], sep: string): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const item of [...(primary ?? "").split(sep), ...extras]) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    merged.push(item);
  }
  return merged.join(sep);
}

export function resolveDesktopEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  execShell: ShellEnvExecutor = defaultShellEnvExecutor,
): Record<string, string> {
  const base = stringEnv(baseEnv);
  if (platform === "win32") {
    const extras: string[] = [];
    if (base.USERPROFILE) extras.push(`${base.USERPROFILE}\\.local\\bin`);
    if (base.APPDATA) extras.push(`${base.APPDATA}\\npm`);
    if (extras.length === 0) return base;
    const pathKey = Object.keys(base).find((key) => key.toLowerCase() === "path") ?? "PATH";
    return { ...base, [pathKey]: mergeUniquePath(base[pathKey], extras, ";") };
  }
  const shell = base.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  const merged = { ...base };
  try {
    const loginEnv = parseNullSeparatedEnv(execShell(shell, ["-ilc", "env -0"], 3000));
    for (const key of ["PATH", "HOME", "LANG", "LC_ALL"]) {
      if (loginEnv[key]) merged[key] = loginEnv[key]!;
    }
    for (const [key, value] of Object.entries(loginEnv)) {
      if (/^(?:https?|all|no)_proxy$/i.test(key)) merged[key] = value;
    }
  } catch {
    if (base.PATH) merged.PATH = base.PATH;
  }
  const home = merged.HOME ?? base.HOME;
  const extras = ["/opt/homebrew/bin", "/usr/local/bin", ...(home ? [`${home}/.local/bin`] : [])];
  merged.PATH = mergeUniquePath(merged.PATH, extras, ":");
  return merged;
}

function stringEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) if (typeof value === "string") env[key] = value;
  return env;
}

function defaultShellEnvExecutor(shell: string, args: string[], timeoutMs: number): string {
  return execFileSync(shell, args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"] });
}
