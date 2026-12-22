import { resolve } from "node:path";
import { applyCustomProviderRouting, applyMagpieRouting, bootstrapEngineConfig, type EngineHomes } from "./credentials.js";
import { resolveMagpieBaseUrl, resolveMagpieConfigDir } from "./discovery.js";
import { discoverExternalMcpServers } from "./external-mcp.js";
import { assertEngineProviderSource, type ProviderStore } from "./providers.js";
import { collectSessionSkillDirs } from "./skills.js";

export { assertEngineProviderSource } from "./providers.js";
import { buildWorkerEnvironment } from "./session-env.js";
import type { DiscoveredModel, EngineName, EnvironmentSpec, ProviderSource, RoleSpec, SessionSpec, WorkerRecord } from "./types.js";

export interface RoutedSessionOptions {
  runtime: string;
  projectRoot: string;
  cwd: string;
  taskId: string;
  sessionId: string;
  workerId: string;
  role: string;
  engine: EngineName;
  providerSource?: ProviderSource;
  providerId?: string;
  magpieBaseUrl?: string;
  model?: string;
  effort?: string;
  access: "write" | "read_only";
  sandbox?: RoleSpec["sandbox"];
  systemPrompt: string;
  engineSessionRef?: string;
  environment: EnvironmentSpec;
  worker?: WorkerRecord;
  providers?: ProviderStore;
  home?: string;
  discoveredModel?: DiscoveredModel;
}

export function buildRoutedSessionSpec(options: RoutedSessionOptions): { spec: SessionSpec; homes: EngineHomes } {
  const providerSource = options.providerSource ?? "native";
  assertEngineProviderSource(options.engine, providerSource);
  const homes = bootstrapEngineConfig(options.runtime, options.home);
  let env = buildWorkerEnvironment({
    environment: options.environment, runtime: options.runtime, homes, projectRoot: options.projectRoot, taskId: options.taskId,
    engine: options.engine, ...(options.home ? { hostHome: options.home } : {}),
    ...(options.worker ? { worker: options.worker } : {}),
  });
  let model = options.model;
  let magpieBaseUrl: string | undefined;
  if (providerSource === "magpie") {
    magpieBaseUrl = options.magpieBaseUrl || resolveMagpieBaseUrl(resolveMagpieConfigDir(options.home), options.providers?.getEngineSettings().magpie_url_override);
    const routed = applyMagpieRouting({
      runtime: options.runtime, engine: options.engine, baseUrl: magpieBaseUrl,
      ...(model ? { model } : {}), env, ...(options.home ? { home: options.home } : {}),
      ...(options.discoveredModel ? { discoveredModel: options.discoveredModel } : {}),
      sessionId: options.sessionId,
    });
    env = routed.env;
    model = routed.model;
  }
  if (providerSource === "custom") {
    if (!options.providers) throw new Error("自定义供应商服务不可用");
    const provider = options.providerId ? options.providers.getRecord(options.providerId) : undefined;
    if (!provider) throw new Error("所选自定义供应商不存在或已删除");
    if (!provider.enabled) throw new Error(`自定义供应商「${provider.name}」已停用`);
    const secret = options.providers.getSecret(provider.id);
    const routed = applyCustomProviderRouting({
      runtime: options.runtime, engine: options.engine, provider,
      ...(secret ? { apiKey: secret } : {}),
      ...(model ? { model } : {}), env, ...(options.home ? { home: options.home } : {}),
      sessionId: options.sessionId,
    });
    env = routed.env;
    model = routed.model;
  }
  const engineSettings = options.providers?.getEngineSettings() ?? {};
  let command: string | undefined;
  let args: string[] | undefined;
  if (options.engine === "claude-code" && engineSettings.claude_binary?.trim()) command = engineSettings.claude_binary.trim();
  if (options.engine === "codex" && engineSettings.codex_binary?.trim()) command = engineSettings.codex_binary.trim();
  if (options.engine === "antigravity") {
    if (engineSettings.agy_binary?.trim()) command = engineSettings.agy_binary.trim();
    if (engineSettings.agy_args?.length) args = [...engineSettings.agy_args];
  }
  if (options.engine === "acp" && engineSettings.acp_command?.trim()) {
    command = engineSettings.acp_command.trim();
    args = engineSettings.acp_args;
    env = { ...env, ...(engineSettings.acp_env ?? {}) };
  }
  const skillDirs = collectSessionSkillDirs(options.cwd, { ...(options.home ? { home: options.home } : {}) });
  const externalMcpServers = discoverExternalMcpServers({ cwd: options.cwd, ...(options.home ? { home: options.home } : {}) });
  return {
    homes,
    spec: {
      sessionId: options.sessionId, workerId: options.workerId, role: options.role, cwd: options.cwd,
      ...(model ? { model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      providerSource, ...(magpieBaseUrl ? { magpieBaseUrl } : {}),
      access: options.access, sandbox: options.sandbox ?? "L1",
      systemPrompt: options.systemPrompt,
      env, ...(options.engineSessionRef ? { engineSessionRef: options.engineSessionRef } : {}),
      ...(skillDirs.length > 0 ? { skillDirs } : {}),
      ...(externalMcpServers.length > 0 ? { externalMcpServers } : {}),
      logDir: resolve(options.runtime, "logs"),
      ...(command ? { command } : {}), ...(args ? { args } : {}),
    },
  };
}
