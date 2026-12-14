import { z } from "zod";
import type { Database } from "./db.js";
import type { Logger } from "./log.js";
import { resolveMagpieBaseUrl, resolveMagpieConfigDir } from "./discovery.js";
import { assertEngineProviderSource, compatibleEngines, type ProviderStore } from "./providers.js";
import { collabRoleProfileSchema } from "./collab-schemas.js";
import type {
  CollabRoleProfile, DiscoverySnapshot, EngineAdapter, EngineName,
  FusionConfig, FusionOverrides, FusionSidekickTier,
} from "./types.js";

const ENGINE_PREFERENCE: EngineName[] = ["claude-code", "codex", "antigravity", "pi", "acp"];

export const fusionSidekickTierSchema = z.enum(["standard", "strong"]);

export const fusionConfigSchema = z.object({
  lead: collabRoleProfileSchema,
  sidekick: collabRoleProfileSchema,
  sidekick_tier: fusionSidekickTierSchema.default("standard"),
  max_delegation_minutes: z.number().int().min(1).max(60).default(15),
});

export const fusionOverridesSchema = z.object({
  lead: collabRoleProfileSchema.partial().optional(),
  sidekick: collabRoleProfileSchema.partial().optional(),
  sidekick_tier: fusionSidekickTierSchema.optional(),
  max_delegation_minutes: z.number().int().min(1).max(60).optional(),
});

export const fusionDelegationInputSchema = z.object({
  brief: z.string().trim().min(1, "委派任务简报不能为空"),
  mode: z.enum(["execute", "explore", "verify"]).optional(),
  constraints: z.array(z.string().trim().min(1)).max(20).optional(),
  acceptance: z.array(z.string().trim().min(1)).max(20).optional(),
  target_files: z.array(z.string().trim().min(1)).max(50).optional(),
  reset_context: z.boolean().optional(),
  assistant_id: z.string().trim().min(1).optional(),
});

export class FusionConfigStore {
  constructor(private readonly db: Database, private readonly log?: Logger) {}

  get(options: { defaultEngine?: EngineName; discovery?: DiscoverySnapshot } = {}): FusionConfig {
    const saved = this.db.get<FusionConfig>("settings", "fusion");
    if (saved) return fusionConfigSchema.parse(cleanFusionConfig(saved)) as FusionConfig;
    const profile = defaultFusionProfile(options);
    return {
      lead: { ...profile },
      sidekick: { ...profile },
      sidekick_tier: "standard",
      max_delegation_minutes: 15,
    };
  }

  save(input: FusionConfig): FusionConfig {
    const clean = fusionConfigSchema.parse(cleanFusionConfig(input)) as FusionConfig;
    assertEngineProviderSource(clean.lead.engine, clean.lead.provider_source);
    assertEngineProviderSource(clean.sidekick.engine, clean.sidekick.provider_source);
    this.db.put("settings", "fusion", clean);
    this.db.append("fusion.config.saved", { config: clean });
    this.log?.info("fusion.config.saved", { lead: clean.lead.engine, sidekick: clean.sidekick.engine, tier: clean.sidekick_tier });
    return clean;
  }
}

export function mergeFusionConfig(base: FusionConfig, overrides?: FusionOverrides): FusionConfig {
  const merged: FusionConfig = {
    lead: cleanProfile({ ...base.lead, ...(overrides?.lead ?? {}) }),
    sidekick: cleanProfile({ ...base.sidekick, ...(overrides?.sidekick ?? {}) }),
    sidekick_tier: overrides?.sidekick_tier ?? base.sidekick_tier,
    max_delegation_minutes: overrides?.max_delegation_minutes ?? base.max_delegation_minutes,
  };
  return fusionConfigSchema.parse(cleanFusionConfig(merged)) as FusionConfig;
}

export function normalizeFusionOverrides(input?: FusionOverrides): FusionOverrides | undefined {
  if (input === undefined) return undefined;
  const parsed = fusionOverridesSchema.parse(input);
  const out: FusionOverrides = {};
  if (parsed.lead && Object.keys(parsed.lead).length > 0) out.lead = cleanPartialProfile(parsed.lead);
  if (parsed.sidekick && Object.keys(parsed.sidekick).length > 0) out.sidekick = cleanPartialProfile(parsed.sidekick);
  if (parsed.sidekick_tier !== undefined) out.sidekick_tier = parsed.sidekick_tier;
  if (parsed.max_delegation_minutes !== undefined) out.max_delegation_minutes = parsed.max_delegation_minutes;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateFusionProfile(
  roleLabel: "主控 Lead" | "副手 Sidekick",
  profile: CollabRoleProfile,
  deps: { adapters: Map<string, EngineAdapter>; providers?: ProviderStore; discovery?: DiscoverySnapshot },
): void {
  if (!deps.adapters.has(profile.engine)) throw new Error(`${roleLabel}所选引擎不可用: ${profile.engine}`);
  assertEngineProviderSource(profile.engine, profile.provider_source);
  const discovered = deps.discovery?.engines.find((item) => item.engine === profile.engine);
  if (deps.discovery && discovered?.installed === false) {
    throw new Error(`${roleLabel}所选引擎 ${profile.engine} 未安装，请先在设置中心配置`);
  }
  if (profile.provider_source === "custom") {
    if (!deps.providers) throw new Error(`${roleLabel}使用自定义供应商，但供应商服务不可用`);
    const provider = profile.provider_id ? deps.providers.getRecord(profile.provider_id) : undefined;
    if (!provider) throw new Error(`${roleLabel}所选自定义供应商不存在或已删除`);
    if (!provider.enabled) throw new Error(`${roleLabel}所选自定义供应商「${provider.name}」已停用`);
    if (!compatibleEngines(provider).includes(profile.engine)) {
      throw new Error(`${roleLabel}所选自定义供应商「${provider.name}」协议与引擎 ${profile.engine} 不兼容`);
    }
  }
  if (profile.provider_source === "magpie") {
    const baseUrl = profile.magpie_base_url || resolveMagpieBaseUrl(resolveMagpieConfigDir(), deps.providers?.getEngineSettings().magpie_url_override);
    if (!baseUrl.trim()) throw new Error(`${roleLabel}未配置可用的 Magpie 网关地址`);
    if (deps.discovery?.magpie.status === "not_found") throw new Error(`${roleLabel}使用 Magpie 路由，但未发现 Magpie 网关配置`);
  }
}

export function validateFusionConfig(
  config: FusionConfig,
  deps: { adapters: Map<string, EngineAdapter>; providers?: ProviderStore; discovery?: DiscoverySnapshot },
): void {
  validateFusionProfile("主控 Lead", config.lead, deps);
  validateFusionProfile("副手 Sidekick", config.sidekick, deps);
}

export function sidekickProfileSignature(profile: CollabRoleProfile, tier: FusionSidekickTier): string {
  return JSON.stringify([
    profile.engine,
    profile.provider_source,
    profile.provider_id ?? "",
    profile.magpie_base_url ?? "",
    profile.model ?? "",
    profile.effort ?? "",
    profile.instructions ?? "",
    tier,
  ]);
}

function defaultFusionProfile(options: { defaultEngine?: EngineName; discovery?: DiscoverySnapshot }): CollabRoleProfile {
  const discovery = options.discovery;
  if (discovery) {
    for (const engine of ENGINE_PREFERENCE) {
      const item = discovery.engines.find((entry) => entry.engine === engine);
      if (item?.installed && item.native_authenticated) {
        return { engine, provider_source: "native", ...(item.native_default_model ? { model: item.native_default_model } : {}) };
      }
    }
    if (discovery.magpie.status === "online") {
      for (const engine of ENGINE_PREFERENCE) {
        const item = discovery.engines.find((entry) => entry.engine === engine);
        if (!item?.installed || engine === "antigravity" || engine === "acp") continue;
        const model = discovery.magpie.models.find((entry) => entry.id === "group/one")?.id
          ?? discovery.magpie.models.find((entry) => entry.is_routing_group)?.id
          ?? discovery.magpie.models[0]?.id;
        return { engine, provider_source: "magpie", magpie_base_url: discovery.magpie.base_url, ...(model ? { model } : {}) };
      }
    }
  }
  return { engine: options.defaultEngine ?? "codex", provider_source: "native" };
}

function cleanFusionConfig(input: FusionConfig): FusionConfig {
  return {
    lead: cleanProfile(input.lead),
    sidekick: cleanProfile(input.sidekick),
    sidekick_tier: input.sidekick_tier === "strong" ? "strong" : "standard",
    max_delegation_minutes: input.max_delegation_minutes ?? 15,
  };
}

function cleanProfile(profile: CollabRoleProfile): CollabRoleProfile {
  const out: CollabRoleProfile = { engine: profile.engine, provider_source: profile.provider_source };
  for (const key of ["provider_id", "magpie_base_url", "model", "effort", "instructions"] as const) {
    const value = profile[key]?.trim();
    if (value) out[key] = value;
  }
  return out;
}

function cleanPartialProfile(profile: Partial<CollabRoleProfile>): Partial<CollabRoleProfile> {
  const out: Partial<CollabRoleProfile> = {};
  if (profile.engine) out.engine = profile.engine;
  if (profile.provider_source) out.provider_source = profile.provider_source;
  for (const key of ["provider_id", "magpie_base_url", "model", "effort", "instructions"] as const) {
    const value = profile[key]?.trim();
    if (value) out[key] = value;
  }
  return out;
}
