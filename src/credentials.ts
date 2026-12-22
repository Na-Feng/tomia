import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { DiscoveredModel, EngineName } from "./types.js";
import { assertEngineProviderSource, hasVersionSuffix } from "./providers.js";
import { safeChmod } from "./platform.js";
import { globalSkillDirs, syncSkillLinks } from "./skills.js";

export interface EngineHomes {
  claude: string;
  codex: string;
  pi: string;
}

export function bootstrapEngineConfig(runtime: string, home = homedir()): EngineHomes {
  const claude = resolve(runtime, "engine-home/claude");
  const codex = resolve(runtime, "engine-home/codex");
  const pi = resolve(runtime, "engine-home/pi");
  for (const dir of [claude, codex, pi]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  syncIfNewer(resolve(home, ".claude/.credentials.json"), resolve(claude, ".credentials.json"));
  syncIfNewer(resolve(home, ".claude/settings.json"), resolve(claude, "settings.json"));
  syncIfNewer(resolve(home, ".claude.json"), resolve(claude, ".claude.json"));
  syncIfNewer(resolve(home, ".codex/auth.json"), resolve(codex, "auth.json"));
  syncIfNewer(resolve(home, ".codex/config.toml"), resolve(codex, "config.toml"));
  syncIfNewer(resolve(home, ".codex/magpie-models.json"), resolve(codex, "magpie-models.json"));
  syncIfNewer(resolve(home, ".codex/magpie-desktop-models.json"), resolve(codex, "magpie-desktop-models.json"));
  syncIfNewer(resolve(home, ".pi/agent/auth.json"), resolve(pi, "auth.json"));
  syncIfNewer(resolve(home, ".pi/agent/models.json"), resolve(pi, "models.json"));
  syncIfNewer(resolve(home, ".pi/agent/settings.json"), resolve(pi, "settings.json"));
  const sharedSkills = globalSkillDirs(home);
  syncSkillLinks(resolve(claude, "skills"), sharedSkills, home);
  syncSkillLinks(resolve(codex, "skills"), sharedSkills, home);
  return { claude, codex, pi };
}

export function prepareCodexMagpieHome(runtime: string, baseUrl: string, home = homedir()): string {
  const dir = resolve(runtime, "engine-home/codex-magpie");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  syncIfNewer(resolve(home, ".codex/auth.json"), resolve(dir, "auth.json"));
  syncSkillLinks(resolve(dir, "skills"), globalSkillDirs(home), home);
  const normalized = baseUrl.replace(/\/+$/, "");
  const toml = [
    'model_provider = "magpie"',
    "",
    "[model_providers.magpie]",
    'name = "Magpie"',
    `base_url = "${normalized}/v1"`,
    'env_key = "TOMIA_MAGPIE_KEY"',
    'wire_api = "responses"',
    "",
  ].join("\n");
  writeFileSync(resolve(dir, "config.toml"), toml, { mode: 0o600 });
  return dir;
}

export function resolvePiMagpieProtocol(modelId?: string, discovered?: DiscoveredModel): {
  providerKey: "magpie" | "magpie_anthropic" | "magpie_responses";
  api: "openai-completions" | "anthropic-messages" | "openai-responses";
  baseUrlSuffix: "" | "/v1";
  compat: Record<string, unknown>;
} {
  const isGroup = Boolean(discovered?.is_routing_group || modelId?.trim().startsWith("group/"));
  const endpoints = discovered?.native_endpoints ?? [];
  if (!isGroup && /(?:^|\/)claude[-_]/i.test(modelId ?? "") && (endpoints.length === 0 || endpoints.includes("/v1/messages"))) {
    return { providerKey: "magpie_anthropic", api: "anthropic-messages", baseUrlSuffix: "", compat: { sendSessionAffinityHeaders: true, sessionAffinityFormat: "openrouter" } };
  }
  if (!isGroup && /(?:^|\/)(?:gpt-|codex|o[134]-)/i.test(modelId ?? "") && endpoints.includes("/v1/responses")) {
    return { providerKey: "magpie_responses", api: "openai-responses", baseUrlSuffix: "/v1", compat: { sessionAffinityFormat: "openai", promptCacheKeyMode: "enabled" } };
  }
  return { providerKey: "magpie", api: "openai-completions", baseUrlSuffix: "/v1", compat: { sendSessionAffinityHeaders: true, sessionAffinityFormat: "openai", promptCacheKeyMode: "enabled" } };
}

type PiProviderModel = Record<string, unknown> & { id?: string };
type PiProviderConfig = Record<string, unknown> & { models?: PiProviderModel[] };
type PiModelsFile = Record<string, unknown> & { providers?: Record<string, PiProviderConfig> };

function stripPiMagpiePrefix(modelId: string): string {
  return modelId.replace(/^(?:magpie_anthropic|magpie_responses|magpie)\//, "");
}

function safeSessionSegment(sessionId?: string): string | undefined {
  const clean = sessionId?.trim().replace(/[^A-Za-z0-9._-]/g, "-");
  return clean ? clean.slice(0, 96) : undefined;
}

export function preparePiMagpieAgentDir(runtime: string, baseUrl: string, modelId?: string, home = homedir(), discovered?: DiscoveredModel, sessionId?: string): string {
  const scoped = safeSessionSegment(sessionId);
  const dir = scoped ? resolve(runtime, "engine-home/pi-magpie/sessions", scoped) : resolve(runtime, "engine-home/pi-magpie");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  syncIfNewer(resolve(home, ".pi/agent/auth.json"), resolve(dir, "auth.json"));
  const normalized = baseUrl.replace(/\/+$/, "");
  const modelsPath = resolve(dir, "models.json");
  let existing: PiModelsFile = {};
  const existingSource = existsSync(modelsPath) ? modelsPath : resolve(home, ".pi/agent/models.json");
  if (existsSync(existingSource)) {
    try { existing = JSON.parse(readFileSync(existingSource, "utf8")) as PiModelsFile; } catch { existing = {}; }
  }
  const providers: Record<string, PiProviderConfig> = {};
  for (const [key, provider] of Object.entries(existing.providers ?? {})) providers[key] = { ...provider, models: [...(provider.models ?? [])] };
  const proto = resolvePiMagpieProtocol(modelId, discovered);
  const previous = providers[proto.providerKey] ?? {};
  const models = [...(previous.models ?? [])];
  if (modelId) {
    const rawModelId = stripPiMagpiePrefix(modelId);
    const nextModel: PiProviderModel = {
      id: rawModelId,
      name: discovered?.label ?? rawModelId,
      reasoning: discovered?.reasoning ?? true,
      input: discovered?.supports_image === false ? ["text"] : ["text", "image"],
      contextWindow: discovered?.context_window ?? 200000,
      compat: proto.compat,
    };
    const index = models.findIndex((item) => item.id === rawModelId);
    if (index >= 0) models[index] = { ...models[index], ...nextModel };
    else models.push(nextModel);
  }
  providers[proto.providerKey] = {
    ...previous,
    baseUrl: `${normalized}${proto.baseUrlSuffix}`,
    apiKey: "magpie-tomia",
    api: proto.api,
    models,
  };
  writeFileSync(modelsPath, JSON.stringify({ ...existing, providers }, null, 2), { mode: 0o600 });
  return dir;
}

export function applyMagpieRouting(options: {
  runtime: string;
  engine: EngineName;
  baseUrl: string;
  model?: string;
  env: Record<string, string>;
  home?: string;
  discoveredModel?: DiscoveredModel;
  sessionId?: string;
}): { env: Record<string, string>; model?: string } {
  assertEngineProviderSource(options.engine, "magpie");
  const normalized = options.baseUrl.replace(/\/+$/, "");
  const env = { ...options.env };
  if (options.engine === "claude-code") {
    env.ANTHROPIC_BASE_URL = normalized;
    env.ANTHROPIC_AUTH_TOKEN = "magpie-tomia";
    return { env, ...(options.model ? { model: options.model } : {}) };
  }
  if (options.engine === "codex") {
    env.CODEX_HOME = prepareCodexMagpieHome(options.runtime, normalized, options.home);
    env.TOMIA_MAGPIE_KEY = "magpie-tomia";
    return { env, ...(options.model ? { model: options.model } : {}) };
  }
  if (options.engine === "pi") {
    env.TOMIA_AGENT_DIR = preparePiMagpieAgentDir(options.runtime, normalized, options.model, options.home, options.discoveredModel, options.sessionId);
    const raw = options.model ? stripPiMagpiePrefix(options.model) : undefined;
    const proto = resolvePiMagpieProtocol(raw, options.discoveredModel);
    return { env, ...(raw ? { model: `${proto.providerKey}/${raw}` } : {}) };
  }
  return { env, ...(options.model ? { model: options.model } : {}) };
}


export function applyCustomProviderRouting(options: {
  runtime: string;
  engine: EngineName;
  provider: {
    id: string;
    name: string;
    protocol: "anthropic-messages" | "openai-responses" | "openai-chat";
    base_url: string;
    anthropic_base_url?: string;
    models?: Array<{ id: string; reasoning?: boolean; supports_image?: boolean; context_window?: number }>;
  };
  apiKey?: string;
  model?: string;
  env: Record<string, string>;
  home?: string;
  sessionId?: string;
}): { env: Record<string, string>; model?: string } {
  assertEngineProviderSource(options.engine, "custom");
  const env = { ...options.env };
  const provider = options.provider;
  const safeId = provider.id.replace(/[^A-Za-z0-9_-]/g, "-");
  if (options.engine === "claude-code") {
    const raw = (provider.protocol === "anthropic-messages" ? provider.base_url : provider.anthropic_base_url)?.trim();
    if (!raw) throw new Error(`供应商「${provider.name}」缺少 Anthropic Messages 兼容端点，无法用于 Claude Code`);
    env.ANTHROPIC_BASE_URL = raw.replace(/\/+$/, "").replace(/\/v1$/, "");
    if (options.apiKey) {
      env.ANTHROPIC_API_KEY = options.apiKey;
      env.ANTHROPIC_AUTH_TOKEN = options.apiKey;
    }
    return { env, ...(options.model ? { model: options.model } : {}) };
  }
  if (options.engine === "codex") {
    if (provider.protocol !== "openai-responses" && provider.protocol !== "openai-chat") {
      throw new Error(`供应商「${provider.name}」协议不兼容 Codex，请选择 OpenAI Responses 或 OpenAI Chat`);
    }
    const dir = resolve(options.runtime, `engine-home/codex-custom-${safeId}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    syncSkillLinks(resolve(dir, "skills"), globalSkillDirs(options.home), options.home);
    const base = provider.base_url.replace(/\/+$/, "");
    const url = hasVersionSuffix(base) ? base : `${base}/v1`;
    writeFileSync(resolve(dir, "config.toml"), [
      'model_provider = "custom"', "", "[model_providers.custom]", `name = "${provider.name.replace(/"/g, "'")}"`, `base_url = "${url}"`,
      'env_key = "TOMIA_CUSTOM_API_KEY"', `wire_api = "${provider.protocol === "openai-responses" ? "responses" : "chat"}"`, "",
    ].join("\n"), { mode: 0o600 });
    env.CODEX_HOME = dir;
    env.TOMIA_CUSTOM_API_KEY = options.apiKey ?? "tomia-custom";
    return { env, ...(options.model ? { model: options.model } : {}) };
  }
  if (options.engine === "pi") {
    const scoped = safeSessionSegment(options.sessionId);
    const dir = scoped ? resolve(options.runtime, `engine-home/pi-custom-${safeId}/sessions`, scoped) : resolve(options.runtime, `engine-home/pi-custom-${safeId}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const base = provider.base_url.replace(/\/+$/, "");
    const api = provider.protocol === "anthropic-messages" ? "anthropic-messages" : provider.protocol === "openai-responses" ? "openai-responses" : "openai-completions";
    const key = `custom_${safeId}`;
    writeFileSync(resolve(dir, "models.json"), JSON.stringify({ providers: { [key]: {
      baseUrl: provider.protocol === "anthropic-messages" ? base : hasVersionSuffix(base) ? base : `${base}/v1`, ...(options.apiKey ? { apiKey: options.apiKey } : {}), api,
      models: options.model ? [{
        id: options.model,
        name: options.model,
        reasoning: provider.models?.find((item) => item.id === options.model)?.reasoning ?? true,
        input: provider.models?.find((item) => item.id === options.model)?.supports_image === false ? ["text"] : ["text", "image"],
        contextWindow: provider.models?.find((item) => item.id === options.model)?.context_window ?? 200000,
      }] : [],
    } } }, null, 2), { mode: 0o600 });
    env.TOMIA_AGENT_DIR = dir;
    return { env, ...(options.model ? { model: `${key}/${options.model}` } : {}) };
  }
  return { env, ...(options.model ? { model: options.model } : {}) };
}

function syncIfNewer(source: string, target: string): void {
  if (!existsSync(source)) return;
  if (existsSync(target)) {
    const src = statSync(source);
    const dst = statSync(target);
    if (src.mtimeMs <= dst.mtimeMs && src.size === dst.size) return;
  }
  copyFileSync(source, target);
  safeChmod(target, 0o600);
}
