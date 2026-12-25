import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { client, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { resolveAgyBinary } from "./adapters/acp-shared.js";
import { ENGINE_MIN_VERSIONS, engineInstallHint, findSystemBinary, isVersionCompatible } from "./adapters/engine-binaries.js";
import { isKnownImageModelId } from "./image-gen.js";
import { discoverSafeExternalMcpServers } from "./external-mcp.js";
import { prepareSpawnCommand } from "./platform.js";
import { discoverGlobalSkills } from "./skills.js";
import { TOMIA_VERSION } from "./version.js";
import type { DiscoveredEngine, DiscoveredModel, DiscoverySnapshot, EngineAdapter, EngineName, EngineSettingsRecord, SafeCustomProvider } from "./types.js";

const execFileAsync = promisify(execFile);

export interface DiscoverOptions {
  adapters: Map<string, EngineAdapter>;
  home?: string;
  magpieUrl?: string;
  xdgConfigHome?: string;
  engineSettings?: EngineSettingsRecord;
  customProviders?: SafeCustomProvider[];
  runtimeDir?: string;
  forceRefresh?: boolean;
}

export async function discoverEnvironment(options: DiscoverOptions): Promise<DiscoverySnapshot> {
  const home = options.home ?? homedir();
  const magpieDir = resolveMagpieConfigDir(home, options.xdgConfigHome);
  const baseUrl = resolveMagpieBaseUrl(magpieDir, options.magpieUrl ?? options.engineSettings?.magpie_url_override);
  const [magpie, engines] = await Promise.all([
    probeMagpie(baseUrl, magpieDir),
    probeEngines(options.adapters, home, options.engineSettings, options.runtimeDir, options.forceRefresh),
  ]);
  const mcp_servers = discoverSafeExternalMcpServers({
    home,
    ...(options.xdgConfigHome ? { xdgConfigHome: options.xdgConfigHome } : {}),
  });
  const skills = discoverGlobalSkills({
    force: Boolean(options.forceRefresh),
    home,
    ...(options.xdgConfigHome ? { xdgConfigHome: options.xdgConfigHome } : {}),
  }).map((skill) => ({
    name: skill.name,
    description: skill.description,
    path: skill.path,
    ...(skill.origin ? { origin: skill.origin } : {}),
  }));
  return {
    magpie,
    engines,
    mcp_servers,
    skills,
    detected_at: new Date().toISOString(),
    ...(options.customProviders ? { custom_providers: options.customProviders } : {}),
    ...(options.engineSettings ? { engine_settings: options.engineSettings } : {}),
  };
}

export function resolveMagpieConfigDir(home = homedir(), xdg = process.env.XDG_CONFIG_HOME): string {
  return xdg ? resolve(xdg, "magpie") : resolve(home, ".config/magpie");
}

export function resolveMagpieBaseUrl(magpieDir: string, overrideUrl = process.env.TOMIA_MAGPIE_URL): string {
  if (overrideUrl?.trim()) return overrideUrl.trim().replace(/\/+$/, "");
  const settings = readJsonFile(resolve(magpieDir, "settings.json"));
  const port = typeof settings?.port === "number" && Number.isInteger(settings.port) && settings.port > 0 && settings.port < 65536
    ? settings.port
    : 3425;
  return `http://127.0.0.1:${port}`;
}

export async function probeMagpie(baseUrl: string, magpieDir: string): Promise<DiscoverySnapshot["magpie"]> {
  const configured = readSafeMagpieProviders(resolve(magpieDir, "providers.json"));
  const providerNames = new Map(configured.map((item) => [item.id, item.name]));
  try {
    const helloRes = await fetch(`${baseUrl}/api/hello`, { signal: AbortSignal.timeout(1500) });
    if (helloRes.ok) {
      const hello = await helloRes.json() as Record<string, unknown>;
      if (hello.name === "magpie") {
        const models = await fetchMagpieModels(baseUrl, providerNames);
        return {
          status: "online",
          base_url: baseUrl,
          ...(typeof hello.version === "string" ? { version: hello.version } : {}),
          configured_providers: configured,
          models,
        };
      }
    }
  } catch { /* gateway offline or unreachable */ }
  return {
    status: configured.length > 0 ? "offline_configured" : "not_found",
    base_url: baseUrl,
    configured_providers: configured,
    models: [],
  };
}

export async function fetchMagpieModels(baseUrl: string, providerNames: Map<string, string>): Promise<DiscoveredModel[]> {
  const res = await fetch(`${baseUrl}/v1/models`, {
    headers: { authorization: "Bearer magpie-tomia" },
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) return [];
  const body = await res.json() as { data?: Array<Record<string, unknown>> };
  const list = Array.isArray(body.data) ? body.data : [];
  const models: DiscoveredModel[] = [];
  for (const item of list) {
    const id = typeof item.id === "string" ? item.id : "";
    if (!id) continue;
    const isGroup = id.startsWith("group/");
    const rawProvider = typeof item.owned_by === "string" && item.owned_by
      ? item.owned_by
      : (id.includes("/") ? id.split("/")[0] ?? "magpie" : "magpie");
    const providerId = isGroup ? "group" : rawProvider;
    const magpieLabel = typeof item.magpie_label === "string" ? item.magpie_label : "";
    const vendorFromLabel = !isGroup && magpieLabel.includes(" · ") ? magpieLabel.split(" · ").slice(1).join(" · ").trim() : "";
    const providerLabel = isGroup ? "路由分组" : (vendorFromLabel || providerNames.get(providerId) || providerId);
    const label = typeof item.display_name === "string" && item.display_name ? item.display_name : id;
    const levels = parseReasoningLevels(item);
    const modalities = parseInputModalities(item.modalities);
    const outputModalities = parseOutputModalities(item.modalities);
    const nativeEndpoints = Array.isArray(item.native_endpoints)
      ? item.native_endpoints.filter((ep): ep is string => typeof ep === "string" && ep.length > 0)
      : undefined;
    const supportsImage = modalities ? modalities.includes("image") : true;
    const outputsImage = Boolean(
      outputModalities?.includes("image") ||
      nativeEndpoints?.some((ep) => ep.includes("/images/")) ||
      isKnownImageModelId(id),
    );
    models.push({
      id,
      label,
      provider_id: providerId,
      provider_label: providerLabel,
      ...(isGroup ? { is_routing_group: true } : {}),
      source: "magpie",
      reasoning: Boolean(item.reasoning) || levels.length > 0,
      reasoning_levels: levels,
      supports_image: supportsImage,
      ...(outputsImage ? { outputs_image: true } : {}),
      ...(nativeEndpoints?.length ? { native_endpoints: nativeEndpoints } : {}),
      ...(typeof item.context_window === "number" ? { context_window: item.context_window } : {}),
    });
  }
  return models;
}

function parseInputModalities(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) return raw.map(String);
  if (raw && typeof raw === "object") {
    const input = (raw as Record<string, unknown>).input;
    if (Array.isArray(input)) return input.map(String);
  }
  return undefined;
}

function parseOutputModalities(raw: unknown): string[] | undefined {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const output = (raw as Record<string, unknown>).output;
    if (Array.isArray(output)) return output.map(String);
  }
  return undefined;
}

function parseReasoningLevels(item: Record<string, unknown>): string[] {
  if (Array.isArray(item.reasoning_levels)) {
    return item.reasoning_levels.filter((v): v is string => typeof v === "string" && v.length > 0);
  }
  if (Array.isArray(item.supported_reasoning_levels)) {
    return item.supported_reasoning_levels
      .map((entry) => typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>).effort : undefined)
      .filter((v): v is string => typeof v === "string" && v.length > 0);
  }
  return [];
}

export function readSafeMagpieProviders(filePath: string): Array<{ id: string; name: string; preset?: string }> {
  const raw = readJsonFile(filePath);
  const items = Array.isArray(raw) ? raw : (Array.isArray(raw?.providers) ? raw.providers : []);
  const safe: Array<{ id: string; name: string; preset?: string }> = [];
  for (const entry of items) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id : "";
    if (!id) continue;
    const name = typeof obj.name === "string" && obj.name ? obj.name : id;
    const preset = typeof obj.preset === "string" && obj.preset ? obj.preset : undefined;
    safe.push({ id, name, ...(preset ? { preset } : {}) });
  }
  return safe;
}

async function probeEngines(adapters: Map<string, EngineAdapter>, home: string, engineSettings?: EngineSettingsRecord, runtimeDir?: string, forceRefresh?: boolean): Promise<DiscoveredEngine[]> {
  const order: EngineName[] = ["codex", "claude-code", "antigravity", "pi", "acp"];
  return Promise.all(order.map(async (engine) => {
    const adapter = adapters.get(engine);
    let capabilities: Record<string, unknown> = {};
    if (adapter) {
      try { capabilities = await adapter.capabilities(); } catch { capabilities = {}; }
    }
    if (engine === "codex") {
      const resolvedPath = findSystemBinary("codex", engineSettings?.codex_binary, { home });
      const version = resolvedPath ? await probeVersion(resolvedPath) : undefined;
      const minVersion = ENGINE_MIN_VERSIONS.codex;
      const compatible = version ? isVersionCompatible(version, minVersion) : undefined;
      const installHint = engineInstallHint("codex");
      const authExists = existsSync(resolve(home, ".codex/auth.json")) || Boolean(process.env.OPENAI_API_KEY);
      const toml = readTextFile(resolve(home, ".codex/config.toml"));
      const modelMatch = /^\s*model\s*=\s*"([^"]+)"/m.exec(toml);
      return {
        engine, installed: Boolean(version),
        ...(version ? { version } : {}),
        ...(resolvedPath && version ? { resolved_path: resolvedPath } : {}),
        ...(minVersion ? { min_version: minVersion } : {}),
        ...(compatible !== undefined ? { version_compatible: compatible } : {}),
        ...(installHint ? { install_hint: installHint } : {}),
        native_authenticated: authExists || /^\s*model_provider\s*=/m.test(toml),
        ...(modelMatch?.[1] ? { native_default_model: modelMatch[1] } : {}),
        capabilities,
      };
    }
    if (engine === "claude-code") {
      const resolvedPath = findSystemBinary("claude", engineSettings?.claude_binary, { home });
      const version = resolvedPath ? await probeVersion(resolvedPath) : undefined;
      const minVersion = ENGINE_MIN_VERSIONS["claude-code"];
      const compatible = version ? isVersionCompatible(version, minVersion) : undefined;
      const installHint = engineInstallHint("claude-code");
      const settings = readJsonFile(resolve(home, ".claude/settings.json"));
      const envBlock = (settings?.env ?? {}) as Record<string, unknown>;
      const authExists = existsSync(resolve(home, ".claude/.credentials.json"))
        || Boolean(envBlock.ANTHROPIC_AUTH_TOKEN || envBlock.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY);
      const model = typeof settings?.model === "string" ? settings.model : (typeof envBlock.ANTHROPIC_MODEL === "string" ? envBlock.ANTHROPIC_MODEL : undefined);
      return {
        engine, installed: Boolean(version),
        ...(version ? { version } : {}),
        ...(resolvedPath && version ? { resolved_path: resolvedPath } : {}),
        ...(minVersion ? { min_version: minVersion } : {}),
        ...(compatible !== undefined ? { version_compatible: compatible } : {}),
        ...(installHint ? { install_hint: installHint } : {}),
        native_authenticated: authExists, ...(model ? { native_default_model: model } : {}),
        capabilities,
      };
    }
    if (engine === "antigravity") {
      return probeAntigravity(home, capabilities, engineSettings, runtimeDir, forceRefresh);
    }
    if (engine === "pi") {
      const settings = readJsonFile(resolve(home, ".pi/agent/settings.json"));
      const auth = readJsonFile(resolve(home, ".pi/agent/auth.json"));
      const models = readJsonFile(resolve(home, ".pi/agent/models.json"));
      const hasAuth = Boolean((auth && Object.keys(auth).length > 0) || (models?.providers && Object.keys(models.providers as Record<string, unknown>).length > 0));
      const defProvider = typeof settings?.defaultProvider === "string" ? settings.defaultProvider : "";
      const defModel = typeof settings?.defaultModel === "string" ? settings.defaultModel : "";
      const combined = defProvider && defModel ? `${defProvider}/${defModel}` : (defModel || undefined);
      return {
        engine, installed: true, version: "embedded 1.6.0",
        native_authenticated: hasAuth, ...(combined ? { native_default_model: combined } : {}),
        capabilities,
      };
    }
    return { engine, installed: true, native_authenticated: Boolean(engineSettings?.acp_command?.trim()), capabilities };
  }));
}


const THOUGHT_LEVEL_ORDER = ["low", "medium", "high", "xhigh"] as const;

function sortThoughtLevels(levels: string[]): string[] {
  const known = THOUGHT_LEVEL_ORDER.filter((level) => levels.includes(level));
  const unknown = levels.filter((level) => !(THOUGHT_LEVEL_ORDER as readonly string[]).includes(level));
  return [...known, ...unknown];
}

interface AgyProbeResult {
  native_authenticated: boolean;
  native_models: DiscoveredModel[];
  defaultModel?: string;
  subscriptionTier?: string;
  authHint?: string;
}

const agyProbeCache = new Map<string, { at: number; result: AgyProbeResult }>();
const AGY_CACHE_TTL = 5 * 60_000;

export function groupFlatAntigravityModels(entries: Array<{ id: string; label: string }>, supportsImage = true, subscriptionTier?: string): DiscoveredModel[] {
  const providerLabel = subscriptionTier ? `Antigravity · ${subscriptionTier}` : "Antigravity";
  const groups = new Map<string, { levels: string[]; label: string; ids: string[] }>();
  const standalone: Array<{ id: string; label: string }> = [];
  for (const entry of entries) {
    const match = entry.id.match(/^(.+)-(low|medium|high|xhigh)$/);
    if (!match) {
      standalone.push(entry);
      continue;
    }
    const baseId = match[1] ?? "";
    const level = match[2] ?? "";
    const label = entry.label.replace(/\s*\((?:Low|Medium|High|XHigh|Extra)\)$/, "").trim();
    const group = groups.get(baseId) ?? { levels: [], label, ids: [] };
    if (!group.levels.includes(level)) group.levels.push(level);
    group.ids.push(entry.id);
    if (!group.label && label) group.label = label;
    groups.set(baseId, group);
  }
  const models: DiscoveredModel[] = [];
  for (const [baseId, group] of groups) {
    if (group.levels.length >= 2) {
      models.push({
        id: baseId, label: group.label || baseId, provider_id: "antigravity", provider_label: providerLabel,
        source: "native", reasoning: true, reasoning_levels: sortThoughtLevels(group.levels), supports_image: supportsImage, compatible_engines: ["antigravity"],
      });
    } else {
      const originalId = group.ids[0] ?? baseId;
      const original = entries.find((entry) => entry.id === originalId);
      models.push({
        id: originalId, label: original?.label || originalId, provider_id: "antigravity", provider_label: providerLabel,
        source: "native", reasoning: false, reasoning_levels: [], supports_image: supportsImage, compatible_engines: ["antigravity"],
      });
    }
  }
  for (const entry of standalone) {
    models.push({
      id: entry.id, label: entry.label || entry.id, provider_id: "antigravity", provider_label: providerLabel,
      source: "native", reasoning: false, reasoning_levels: [], supports_image: supportsImage, compatible_engines: ["antigravity"],
    });
  }
  return models;
}

export function parseAntigravitySessionCatalog(sessionResponse: Record<string, unknown>, supportsImage = true): { models: DiscoveredModel[]; defaultModel?: string; subscriptionTier?: string } {
  const meta = sessionResponse._meta as Record<string, unknown> | undefined;
  const tier = (meta?.antigravity as Record<string, unknown> | undefined)?.tier as Record<string, unknown> | undefined;
  const tierName = typeof tier?.name === "string" ? tier.name.trim() : "";
  const subscriptionTier = tierName || undefined;
  const providerLabel = subscriptionTier ? `Antigravity · ${subscriptionTier}` : "Antigravity";
  const configOptions = Array.isArray(sessionResponse.configOptions) ? sessionResponse.configOptions as Array<Record<string, unknown>> : [];
  const modelOpt = configOptions.find((item) => item.id === "model");
  const thoughtOpt = configOptions.find((item) => item.id === "thought_level");
  const defaultModel = typeof modelOpt?.currentValue === "string" && modelOpt.currentValue.trim() ? modelOpt.currentValue.trim() : undefined;
  const availableModels = Array.isArray((sessionResponse.models as Record<string, unknown> | undefined)?.availableModels)
    ? (sessionResponse.models as Record<string, unknown>).availableModels as Array<Record<string, unknown>>
    : [];
  let models: DiscoveredModel[] = [];
  const options = Array.isArray(modelOpt?.options) ? modelOpt.options as Array<Record<string, unknown>> : [];
  if (options.length > 0) {
    const baseIds = new Set(options.map((item) => String(item.value ?? "")).filter(Boolean));
    for (const option of options) {
      const id = String(option.value ?? "");
      if (!id) continue;
      const label = typeof option.name === "string" && option.name ? option.name : id;
      let levels: string[] = THOUGHT_LEVEL_ORDER.filter((level) =>
        availableModels.some((entry) => entry.modelId === `${id}-${level}`) && !baseIds.has(`${id}-${level}`));
      if (availableModels.length === 0 && id === defaultModel && Array.isArray(thoughtOpt?.options)) {
        const thoughtValues = (thoughtOpt.options as Array<Record<string, unknown>>).map((item) => String(item.value ?? "")).filter(Boolean);
        levels = sortThoughtLevels(thoughtValues);
      }
      models.push({
        id, label, provider_id: "antigravity", provider_label: providerLabel, source: "native",
        reasoning: levels.length > 0, reasoning_levels: [...levels], supports_image: supportsImage, compatible_engines: ["antigravity"],
      });
    }
  } else if (availableModels.length > 0) {
    const entries = availableModels.map((entry) => ({
      id: String(entry.modelId ?? ""),
      label: String(entry.displayName ?? entry.name ?? entry.modelId ?? ""),
    })).filter((entry) => entry.id);
    models = groupFlatAntigravityModels(entries, supportsImage, subscriptionTier);
  }
  return { models, ...(defaultModel ? { defaultModel } : {}), ...(subscriptionTier ? { subscriptionTier } : {}) };
}

export function parseAgyModelsOutput(stdout: string, supportsImage = true): DiscoveredModel[] {
  const entries: Array<{ id: string; label: string }> = [];
  for (const line of stdout.split("\n")) {
    if (!line.includes("\t")) continue;
    const [rawId, rawLabel] = line.split("\t");
    const id = (rawId ?? "").trim();
    const label = (rawLabel ?? "").trim();
    if (!id) continue;
    entries.push({ id, label });
  }
  return groupFlatAntigravityModels(entries, supportsImage);
}

function agyProbeEnv(home: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home, NO_COLOR: "1" };
  for (const key of ["PATH", "SHELL", "LANG", "NODE_ENV", "USER", "TMPDIR", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function probeAntigravityAcp(binary: string, home: string, runtimeDir?: string): Promise<{ models: DiscoveredModel[]; defaultModel?: string; subscriptionTier?: string }> {
  const args = ["acp", "--disable-telemetry"];
  if (runtimeDir) {
    mkdirSync(resolve(runtimeDir, "logs"), { recursive: true, mode: 0o700 });
    args.push("--cli_log_file", resolve(runtimeDir, "logs/agy-probe.log"));
  }
  const child = spawn(binary, args, { cwd: runtimeDir ?? process.cwd(), env: agyProbeEnv(home), stdio: ["pipe", "pipe", "pipe"] });
  if (!child.stdin || !child.stdout) throw new Error("agy probe process has no stdio");
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, 10_000);
  try {
    const app = client({ name: "tomia-probe" });
    const stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
    const connection = app.connect(stream);
    try {
      const init = await connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "tomia", version: TOMIA_VERSION } }) as Record<string, unknown>;
      const caps = init.agentCapabilities as Record<string, unknown> | undefined;
      const promptCaps = caps?.promptCapabilities as Record<string, unknown> | undefined;
      const supportsImage = (promptCaps?.image ?? true) !== false;
      const sessionResponse = await connection.agent.request(methods.agent.session.new, { cwd: runtimeDir ?? process.cwd(), mcpServers: [] }) as Record<string, unknown>;
      const sessionId = typeof sessionResponse.sessionId === "string" ? sessionResponse.sessionId : undefined;
      if (sessionId) {
        try {
          await Promise.race([
            connection.agent.request(methods.agent.session.close, { sessionId }),
            new Promise((resolveTimeout) => setTimeout(resolveTimeout, 500)),
          ]);
        } catch { /* best effort */ }
      }
      return parseAntigravitySessionCatalog(sessionResponse, supportsImage);
    } finally {
      connection.close();
    }
  } finally {
    clearTimeout(timer);
    if (!child.killed) child.kill("SIGTERM");
    setTimeout(() => { if (!child.killed) child.kill("SIGKILL"); }, 500).unref();
  }
}

async function probeAntigravity(home: string, capabilities: Record<string, unknown>, engineSettings?: EngineSettingsRecord, runtimeDir?: string, forceRefresh?: boolean): Promise<DiscoveredEngine> {
  const customBinary = engineSettings?.agy_binary?.trim();
  const binary = resolveAgyBinary(customBinary, home);
  const installHint = engineInstallHint("antigravity");
  const version = await probeVersion(binary);
  if (!version) {
    return {
      engine: "antigravity", installed: false, native_authenticated: false,
      auth_hint: "未检测到 agy CLI，请先安装 Antigravity CLI",
      ...(installHint ? { install_hint: installHint } : {}),
      capabilities,
    };
  }
  const settings = readJsonFile(resolve(home, ".gemini/antigravity-cli/settings.json"));
  const settingsModel = typeof settings?.model === "string" && settings.model.trim() ? settings.model.trim() : undefined;
  const cacheKey = `${binary}|${home}|${version}`;
  const cached = agyProbeCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.at < AGY_CACHE_TTL) {
    return buildAgyEngine(cached.result, version, settingsModel, capabilities);
  }
  if (!customBinary && !existsSync(resolve(home, ".gemini")) && !process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    return {
      engine: "antigravity", installed: true, version, native_authenticated: false,
      auth_hint: "未检测到 Antigravity 登录态，请在终端执行 agy 完成 Google 登录",
      native_models: [], ...(settingsModel ? { native_default_model: settingsModel } : {}), capabilities,
    };
  }
  let result: AgyProbeResult;
  try {
    const catalog = await probeAntigravityAcp(binary, home, runtimeDir);
    result = {
      native_authenticated: true, native_models: catalog.models,
      ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
      ...(catalog.subscriptionTier ? { subscriptionTier: catalog.subscriptionTier } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/Authentication required|-32000|unauthenticated|login/i.test(message)) {
      result = { native_authenticated: false, native_models: [], authHint: "未检测到 Antigravity 登录态，请在终端执行 agy 完成 Google 登录" };
    } else {
      let fallbackModels: DiscoveredModel[] = [];
      try {
        const { stdout } = await execFileAsync(binary, ["models"], { timeout: 8000, env: agyProbeEnv(home) });
        fallbackModels = parseAgyModelsOutput(stdout);
      } catch { /* fallback failed */ }
      result = fallbackModels.length > 0
        ? { native_authenticated: true, native_models: fallbackModels }
        : { native_authenticated: false, native_models: [], authHint: "未检测到 Antigravity 登录态，请在终端执行 agy 完成 Google 登录" };
    }
  }
  agyProbeCache.set(cacheKey, { at: Date.now(), result });
  return buildAgyEngine(result, version, settingsModel, capabilities);
}

function buildAgyEngine(result: AgyProbeResult, version: string, settingsModel: string | undefined, capabilities: Record<string, unknown>): DiscoveredEngine {
  let defaultModel = result.defaultModel;
  if (!defaultModel && settingsModel) {
    const match = result.native_models.find((model) => model.id === settingsModel || settingsModel.startsWith(model.label));
    defaultModel = match?.id ?? settingsModel;
  }
  return {
    engine: "antigravity", installed: true, version,
    native_authenticated: result.native_authenticated,
    ...(defaultModel ? { native_default_model: defaultModel } : {}),
    ...(result.subscriptionTier ? { subscription_tier: result.subscriptionTier } : {}),
    ...(result.authHint ? { auth_hint: result.authHint } : {}),
    native_models: result.native_models,
    capabilities,
  };
}

async function probeVersion(command: string): Promise<string | undefined> {
  try {
    const prepared = prepareSpawnCommand(command, ["--version"]);
    const env = prepared.envPatch ? { ...process.env, ...prepared.envPatch } : process.env;
    const { stdout } = await execFileAsync(prepared.command, prepared.args, { timeout: 3000, env, shell: prepared.shell, windowsHide: true });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function readJsonFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try { return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; } catch { return undefined; }
}

function readTextFile(path: string): string {
  if (!existsSync(path)) return "";
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}
