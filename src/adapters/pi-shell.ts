import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createBashTool, defineTool } from "@earendil-works/pi-coding-agent";
import { terminateProcessTree } from "../platform.js";

export const PI_SHELL_DEFAULT_TIMEOUT_SECONDS = 600;

const CONTROL_ENV_KEYS = [
  "TOMIA_DATA_DIR",
  "TOMIA_DESKTOP_MODE",
  "TOMIA_READY_STDOUT",
  "TOMIA_SESSION_TOKEN",
  "TOMIA_WEB_HOST",
  "TOMIA_WEB_PORT",
  "TOMIA_WEB_ALLOWED_HOSTS",
  "TOMIA_WEB_TOKEN",
  "TOMIA_WEB_ALLOW_QUERY_TOKEN",
  "TOMIA_WEB_SESSION_TTL_SECONDS",
  "TOMIA_IDLE_RELEASE_MS",
  "TOMIA_STALL_MS",
  "TOMIA_STALL_KILL_MS",
  "TOMIA_DISABLE_STARTUP_WARMUP",
  "ELECTRON_RUN_AS_NODE",
];

export function buildPiShellEnv(sessionEnv: Record<string, string>, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string") env[key] = value;
  }
  Object.assign(env, sessionEnv);
  for (const key of CONTROL_ENV_KEYS) delete env[key];
  return env;
}


export function createPiBashTool(cwd: string, sessionEnv: Record<string, string>): ReturnType<typeof defineTool> {
  const base = createBashTool(cwd, {
    operations: createPiShellOperations(),
    spawnHook: (context) => ({ ...context, env: buildPiShellEnv(sessionEnv, context.env) }),
  });
  const runtimeBase = base as typeof base & { promptSnippet?: string; promptGuidelines?: readonly string[] };
  const baseExecute = base.execute as (toolCallId: string, params: Parameters<typeof base.execute>[1], signal: AbortSignal | undefined, onUpdate: Parameters<typeof base.execute>[3], ctx?: unknown) => ReturnType<typeof base.execute>;
  return defineTool({
    name: base.name,
    label: base.label,
    description: `${base.description} If omitted, Tomia applies a ${PI_SHELL_DEFAULT_TIMEOUT_SECONDS} second timeout.`,
    promptSnippet: runtimeBase.promptSnippet,
    promptGuidelines: runtimeBase.promptGuidelines ? [...runtimeBase.promptGuidelines] : undefined,
    parameters: base.parameters,
    outputSchema: base.outputSchema,
    constrainedSampling: base.constrainedSampling,
    prepareArguments: base.prepareArguments,
    executionMode: base.executionMode,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      return baseExecute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}

export interface PiShellOperations {
  exec: (command: string, cwd: string, options: {
    onData: (data: Buffer) => void;
    signal?: AbortSignal;
    timeout?: number;
    env?: NodeJS.ProcessEnv;
  }) => Promise<{ exitCode: number | null }>;
}

export function createPiShellOperations(defaultTimeoutSeconds = PI_SHELL_DEFAULT_TIMEOUT_SECONDS): PiShellOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (signal?.aborted) throw new Error("aborted");
      const timeoutSeconds = timeout ?? defaultTimeoutSeconds;
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) throw new Error("Invalid timeout: must be a finite number of seconds");
      const shell = resolveShell();
      const child = spawn(shell.file, [...shell.args, command], {
        cwd,
        env: env as NodeJS.ProcessEnv,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      const kill = () => {
        if (!child.pid) {
          try { child.kill("SIGKILL"); } catch { /* already exited */ }
          return;
        }
        if (process.platform === "darwin") {
          try { process.kill(-child.pid, "SIGSTOP"); } catch { /* best effort */ }
        }
        try { terminateProcessTree(child.pid, "SIGKILL"); } catch {
          try { child.kill("SIGKILL"); } catch { /* already exited */ }
        }
      };
      const onAbort = () => kill();
      try {
        timer = setTimeout(() => {
          timedOut = true;
          kill();
        }, timeoutSeconds * 1000);
        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
        const exitCode = await waitForChildProcess(child);
        if (signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error(`timeout:${timeoutSeconds}`);
        return { exitCode };
      } finally {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

function resolveShell(): { file: string; args: string[] } {
  if (process.platform !== "win32") return { file: existsSync("/bin/bash") ? "/bin/bash" : "sh", args: ["-c"] };
  const programFiles = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter((value): value is string => Boolean(value));
  for (const root of programFiles) {
    const candidate = join(root, "Git", "bin", "bash.exe");
    if (existsSync(candidate)) return { file: candidate, args: ["-c"] };
  }
  return { file: "bash.exe", args: ["-c"] };
}

function waitForChildProcess(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let postExitTimer: NodeJS.Timeout | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;
    const cleanup = () => {
      if (postExitTimer) clearTimeout(postExitTimer);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
      child.stdout?.removeListener("data", onData);
      child.stderr?.removeListener("data", onData);
    };
    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(code);
    };
    const maybeFinalizeAfterExit = () => {
      if (exited && !settled && stdoutEnded && stderrEnded) finalize(exitCode);
    };
    const armIdleTimer = () => {
      if (postExitTimer) clearTimeout(postExitTimer);
      postExitTimer = setTimeout(() => finalize(exitCode), 100);
    };
    const onData = () => {
      if (exited && !settled) armIdleTimer();
    };
    const onStdoutEnd = () => {
      stdoutEnded = true;
      maybeFinalizeAfterExit();
    };
    const onStderrEnd = () => {
      stderrEnded = true;
      maybeFinalizeAfterExit();
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onExit = (code: number | null) => {
      exited = true;
      exitCode = code;
      maybeFinalizeAfterExit();
      if (!settled) armIdleTimer();
    };
    const onClose = (code: number | null) => finalize(code);
    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}
