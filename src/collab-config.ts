import type { Database } from "./db.js";
import type { Logger } from "./log.js";
import { resolveMagpieBaseUrl, resolveMagpieConfigDir } from "./discovery.js";
import { assertEngineProviderSource, compatibleEngines, type ProviderStore } from "./providers.js";
import { COLLAB_ROLES, COLLAB_ROLE_LABELS, collabConfigSchema } from "./collab-schemas.js";
import type { CollabConfig, CollabOverrides, CollabRoleProfile, DiscoverySnapshot, EngineAdapter, EngineName } from "./types.js";

const ENGINE_PREFERENCE: EngineName[] = ["claude-code", "codex", "antigravity", "pi", "acp"];

export class CollabConfigStore {
  constructor(private readonly db: Database, private readonly log?: Logger) {}

  get(options: { defaultEngine?: EngineName; discovery?: DiscoverySnapshot } = {}): CollabConfig {
    const saved = this.db.get<CollabConfig>("settings", "collab");
    if (saved) return collabConfigSchema.parse(cleanConfig(saved)) as CollabConfig;
    const profile = defaultProfile(options);
    return {
      roles: { analyst: { ...profile }, executor: { ...profile }, reviewer: { ...profile }, deliverer: { ...profile } },
      max_delivery_rounds: 5,
      max_task_review_rounds: 3,
    };
  }

  save(input: CollabConfig): CollabConfig {
    const clean = collabConfigSchema.parse(cleanConfig(input)) as CollabConfig;
    for (const role of COLLAB_ROLES) assertEngineProviderSource(clean.roles[role].engine, clean.roles[role].provider_source);
    this.db.put("settings", "collab", clean);
    this.db.append("collab.config.saved", { config: clean });
    this.log?.info("collab.config.saved", { roles: Object.keys(clean.roles) });
    return clean;
  }
}

export function mergeCollabConfig(base: CollabConfig, overrides?: CollabOverrides): CollabConfig {
  const merged: CollabConfig = {
    roles: { ...base.roles },
    max_delivery_rounds: overrides?.max_delivery_rounds ?? base.max_delivery_rounds,
    max_task_review_rounds: overrides?.max_task_review_rounds ?? base.max_task_review_rounds,
    confirm_plan: overrides?.confirm_plan ?? base.confirm_plan,
  };
  for (const role of COLLAB_ROLES) {
    const override = overrides?.roles?.[role] as Partial<CollabRoleProfile> | undefined;
    merged.roles[role] = cleanProfile({ ...base.roles[role], ...(override ?? {}) });
  }
  const parsed = collabConfigSchema.parse(cleanConfig(merged)) as CollabConfig;
  return deepFreeze(structuredClone(parsed));
}

export function validateCollabConfig(config: CollabConfig, deps: {
  adapters: Map<string, EngineAdapter>;
  providers?: ProviderStore;
  discovery?: DiscoverySnapshot;
}): void {
  for (const role of COLLAB_ROLES) {
    const profile = config.roles[role];
    const label = COLLAB_ROLE_LABELS[role];
    if (!deps.adapters.has(profile.engine)) throw new Error(`角色「${label}」所选引擎不可用: ${profile.engine}`);
    assertEngineProviderSource(profile.engine, profile.provider_source);
    const discovered = deps.discovery?.engines.find((item) => item.engine === profile.engine);
    if (deps.discovery && discovered?.installed === false) {
      throw new Error(`角色「${label}」所选引擎 ${profile.engine} 未安装，请先在设置中心配置`);
    }
    if (profile.provider_source === "custom") {
      if (!deps.providers) throw new Error(`角色「${label}」使用自定义供应商，但供应商服务不可用`);
      const provider = profile.provider_id ? deps.providers.getRecord(profile.provider_id) : undefined;
      if (!provider) throw new Error(`角色「${label}」所选自定义供应商不存在或已删除`);
      if (!provider.enabled) throw new Error(`角色「${label}」所选自定义供应商「${provider.name}」已停用`);
      if (!compatibleEngines(provider).includes(profile.engine)) {
        throw new Error(`角色「${label}」所选自定义供应商「${provider.name}」协议与引擎 ${profile.engine} 不兼容`);
      }
    }
    if (profile.provider_source === "magpie") {
      const baseUrl = profile.magpie_base_url || resolveMagpieBaseUrl(resolveMagpieConfigDir(), deps.providers?.getEngineSettings().magpie_url_override);
      if (!baseUrl.trim()) throw new Error(`角色「${label}」未配置可用的 Magpie 网关地址`);
      if (deps.discovery?.magpie.status === "not_found") throw new Error(`角色「${label}」使用 Magpie 路由，但未发现 Magpie 网关配置`);
    }
  }
}

function defaultProfile(options: { defaultEngine?: EngineName; discovery?: DiscoverySnapshot }): CollabRoleProfile {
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

function cleanConfig(input: CollabConfig): CollabConfig {
  return {
    ...input,
    roles: Object.fromEntries(COLLAB_ROLES.map((role) => [role, cleanProfile(input.roles[role])])),
  } as CollabConfig;
}

function cleanProfile(profile: CollabRoleProfile): CollabRoleProfile {
  const out: CollabRoleProfile = { engine: profile.engine, provider_source: profile.provider_source };
  for (const key of ["provider_id", "magpie_base_url", "model", "effort", "instructions"] as const) {
    const value = profile[key]?.trim();
    if (value) out[key] = value;
  }
  return out;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
