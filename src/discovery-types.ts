import type { EngineName, ProviderProtocol, ProviderSource, SafeCustomProvider, EngineSettingsRecord } from "./types.js";

export type ExternalMcpOrigin = "magpie" | "claude" | "codex" | "pi" | "project";

export interface ExternalMcpServer {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  bearer_token_env_var?: string;
  timeout_sec?: number;
  source: string;
  origin?: ExternalMcpOrigin;
}

export interface DiscoveredMcpServer {
  name: string;
  transport: "stdio" | "http" | "sse";
  origin: ExternalMcpOrigin;
  target?: string;
  title?: string;
  description?: string;
  tool_count?: number;
  skipped_engines?: Array<{ engine: EngineName; reason: string }>;
}

export type DiscoveredSkillOrigin = "magpie" | "agents" | "claude" | "codex" | "pi";

export interface DiscoveredSkill {
  name: string;
  description: string;
  path: string;
  source: ".tomia" | ".agents" | ".claude" | ".codex" | ".pi" | "global";
  origin?: DiscoveredSkillOrigin;
  body: string;
}

export interface DiscoveredSkillSummary {
  name: string;
  description: string;
  path: string;
  origin?: DiscoveredSkillOrigin;
}

export interface DiscoveredModel {
  id: string;
  label: string;
  provider_id: string;
  provider_label?: string;
  is_routing_group?: boolean;
  source: ProviderSource;
  reasoning: boolean;
  reasoning_levels: string[];
  supports_image: boolean;
  outputs_image?: boolean;
  native_endpoints?: string[];
  context_window?: number;
  protocol?: ProviderProtocol;
  compatible_engines?: EngineName[];
}

export interface EngineInstallHint {
  command: string;
  upgrade_command?: string;
  docs_url: string;
}

export interface DiscoveredEngine {
  engine: EngineName;
  installed: boolean;
  version?: string;
  resolved_path?: string;
  min_version?: string;
  version_compatible?: boolean;
  install_hint?: EngineInstallHint;
  native_authenticated: boolean;
  native_default_model?: string;
  native_models?: DiscoveredModel[];
  subscription_tier?: string;
  auth_hint?: string;
  capabilities: Record<string, unknown>;
}

export interface DiscoverySnapshot {
  magpie: {
    status: "online" | "offline_configured" | "not_found";
    base_url: string;
    version?: string;
    configured_providers: Array<{ id: string; name: string; preset?: string }>;
    models: DiscoveredModel[];
  };
  engines: DiscoveredEngine[];
  mcp_servers?: DiscoveredMcpServer[];
  skills?: DiscoveredSkillSummary[];
  detected_at: string;
  partial?: boolean;
  custom_providers?: SafeCustomProvider[];
  engine_settings?: EngineSettingsRecord;
}
