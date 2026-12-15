import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Database } from "./db.js";
import { setRedactedSecrets } from "./policy.js";
import { safeChmod } from "./platform.js";
import { isKnownImageModelId } from "./image-gen.js";
import type { CustomModelConfig, CustomProviderRecord, DefaultImageModelConfig, EngineName, EngineSettingsRecord, ProviderPreset, ProviderProtocol, ProviderSource, SafeCustomProvider } from "./types.js";

function model(id: string, extras: Partial<CustomModelConfig> = {}): CustomModelConfig {
  return { id, enabled: true, reasoning: false, supports_image: true, context_window: 200000, ...extras };
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: "anthropic", name: "Anthropic", protocol: "anthropic-messages", base_url: "https://api.anthropic.com", brand: "anthropic", models: [model("claude-sonnet-4-5", { reasoning: true, reasoning_levels: ["low", "medium", "high"] }), model("claude-opus-4-5", { reasoning: true, reasoning_levels: ["low", "medium", "high"] })] },
  { id: "openai", name: "OpenAI", protocol: "openai-responses", base_url: "https://api.openai.com/v1", brand: "openai", models: [model("gpt-5.2", { reasoning: true, reasoning_levels: ["low", "medium", "high"], context_window: 400000 }), model("gpt-5-mini", { context_window: 400000 })] },
  { id: "openrouter", name: "OpenRouter", protocol: "openai-chat", base_url: "https://openrouter.ai/api/v1", anthropic_base_url: "https://openrouter.ai/api", brand: "openrouter", models: [model("anthropic/claude-sonnet-4.5", { reasoning: true }), model("openai/gpt-5.2", { reasoning: true })] },
  { id: "deepseek", name: "DeepSeek", protocol: "openai-chat", base_url: "https://api.deepseek.com/v1", anthropic_base_url: "https://api.deepseek.com/anthropic", brand: "deepseek", models: [model("deepseek-chat", { reasoning: true, context_window: 128000, supports_image: false }), model("deepseek-reasoner", { reasoning: true, reasoning_levels: ["high"], context_window: 128000, supports_image: false })] },
  { id: "zhipu", name: "智谱 GLM", protocol: "openai-chat", base_url: "https://open.bigmodel.cn/api/paas/v4", anthropic_base_url: "https://open.bigmodel.cn/api/anthropic", brand: "zhipu", models: [model("glm-4.6", { reasoning: true, reasoning_levels: ["low", "medium", "high"], context_window: 200000 })] },
  { id: "kimi", name: "Kimi", protocol: "openai-chat", base_url: "https://api.moonshot.cn/v1", anthropic_base_url: "https://api.moonshot.cn/anthropic", brand: "kimi", models: [model("kimi-k2-0905-preview", { reasoning: true, context_window: 256000, supports_image: false })] },
  { id: "dashscope", name: "通义千问 DashScope", protocol: "openai-chat", base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1", anthropic_base_url: "https://dashscope.aliyuncs.com/api/v2/apps/anthropic", brand: "qwen", models: [model("qwen3-max", { reasoning: true, context_window: 256000 })] },
  { id: "siliconflow", name: "硅基流动 SiliconFlow", protocol: "openai-chat", base_url: "https://api.siliconflow.cn/v1", brand: "openrouter", models: [model("deepseek-ai/DeepSeek-V3.2", { reasoning: true, supports_image: false, context_window: 128000 }), model("Qwen/Qwen3-VL-235B-A22B-Instruct", { context_window: 256000 })] },
  { id: "volcengine", name: "火山方舟", protocol: "openai-chat", base_url: "https://ark.cn-beijing.volces.com/api/v3", brand: "volcengine", models: [model("doubao-seed-1-6-251015", { reasoning: true, context_window: 256000 })] },
  { id: "minimax", name: "MiniMax", protocol: "openai-chat", base_url: "https://api.minimax.io/v1", anthropic_base_url: "https://api.minimax.io/anthropic", brand: "minimax", models: [model("MiniMax-M2", { reasoning: true, context_window: 200000 })] },
  { id: "ollama", name: "Ollama", protocol: "openai-chat", base_url: "http://127.0.0.1:11434/v1", anthropic_base_url: "http://127.0.0.1:11434", brand: "ollama", models: [model("qwen3:32b", { context_window: 32768 })] },
  { id: "lmstudio", name: "LM Studio", protocol: "openai-chat", base_url: "http://127.0.0.1:1234/v1", brand: "openrouter", models: [model("local-model", { context_window: 32768 })] },
  { id: "litellm", name: "LiteLLM / NewAPI", protocol: "openai-chat", base_url: "http://127.0.0.1:4000/v1", anthropic_base_url: "http://127.0.0.1:4000", brand: "openrouter", models: [model("claude-sonnet-4-5", { reasoning: true })] },
  { id: "magpie", name: "Magpie", protocol: "openai-responses", base_url: "http://127.0.0.1:3425/v1", anthropic_base_url: "http://127.0.0.1:3425", brand: "magpie", models: [model("magpie-auto", { reasoning: true })] },
];

export const ANTIGRAVITY_NATIVE_ONLY_ERROR = "Antigravity 引擎仅支持原生官方通道，不支持通过 Magpie 或自定义供应商路由";

export function assertEngineProviderSource(engine: EngineName, providerSource: ProviderSource = "native"): void {
  if (engine === "antigravity" && providerSource !== "native") throw new Error(ANTIGRAVITY_NATIVE_ONLY_ERROR);
}

export function compatibleEnginesForProvider(p: Pick<CustomProviderRecord, "protocol" | "anthropic_base_url">): EngineName[] {
  const out: EngineName[] = [];
  if (p.protocol === "anthropic-messages" || Boolean(p.anthropic_base_url?.trim())) out.push("claude-code");
  if (p.protocol === "openai-responses" || p.protocol === "openai-chat") out.push("codex");
  out.push("pi");
  return out;
}

export const compatibleEngines = compatibleEnginesForProvider;

export function maskApiKey(key?: string): string | undefined {
  if (!key) return undefined;
  if (key.length <= 8) return `${key.slice(0, 1)}••••`;
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

type ProviderInput = Partial<CustomProviderRecord> & { api_key?: string; clear_key?: boolean; name: string; protocol: ProviderProtocol; base_url: string };
type Secrets = Record<string, string>;

export class ProviderStore {
  private readonly secretPath: string;

  constructor(private readonly db: Database, runtimeDir: string) {
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    this.secretPath = resolve(runtimeDir, "provider-secrets.json");
    this.syncRedaction();
  }

  listSafe(): SafeCustomProvider[] {
    const secrets = this.secrets();
    return this.db.list<CustomProviderRecord>("custom_provider").map((record) => ({
      ...record,
      has_key: Boolean(secrets[record.id]),
      ...(maskApiKey(secrets[record.id]) ? { key_mask: maskApiKey(secrets[record.id]) } : {}),
      compatible_engines: compatibleEnginesForProvider(record),
    }));
  }

  getRecord(id: string): CustomProviderRecord | undefined {
    return this.db.get<CustomProviderRecord>("custom_provider", id);
  }

  getSecret(id: string): string | undefined {
    return this.secrets()[id];
  }

  save(input: ProviderInput): SafeCustomProvider {
    validateUrl(input.base_url);
    if (input.anthropic_base_url?.trim()) validateUrl(input.anthropic_base_url);
    const now = new Date().toISOString();
    const existing = input.id ? this.getRecord(input.id) : undefined;
    for (const key of Object.keys(input.headers ?? existing?.headers ?? {})) {
      if (/authorization|api[-_]?key|token|secret|password/i.test(key)) throw new Error(`请求头「${key}」可能包含凭据，请改用 API Key 字段`);
    }
    const id = input.id || `cp-${randomUUID().slice(0, 8)}`;
    const record: CustomProviderRecord = {
      id,
      name: input.name.trim() || "自定义供应商",
      ...(input.preset ? { preset: input.preset } : {}),
      enabled: input.enabled ?? existing?.enabled ?? true,
      protocol: input.protocol,
      base_url: input.base_url.trim().replace(/\/+$/, ""),
      ...(input.anthropic_base_url?.trim() ? { anthropic_base_url: input.anthropic_base_url.trim().replace(/\/+$/, "") } : {}),
      ...(input.headers ?? existing?.headers ? { headers: input.headers ?? existing?.headers } : {}),
      models: Array.isArray(input.models) ? input.models : [],
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    this.db.put("custom_provider", id, record);
    const secrets = this.secrets();
    if (input.clear_key) delete secrets[id];
    else if (input.api_key !== undefined) {
      if (input.api_key.trim()) secrets[id] = input.api_key.trim();
      else delete secrets[id];
    }
    this.writeSecrets(secrets);
    return this.listSafe().find((item) => item.id === id)!;
  }

  delete(id: string): void {
    this.db.delete("custom_provider", id);
    const secrets = this.secrets();
    delete secrets[id];
    this.writeSecrets(secrets);
  }

  getEngineSettings(): EngineSettingsRecord {
    return this.db.get<EngineSettingsRecord>("engine_settings", "default") ?? {};
  }

  saveEngineSettings(input: EngineSettingsRecord): EngineSettingsRecord {
    const clean: EngineSettingsRecord = {};
    for (const key of ["claude_binary", "codex_binary", "agy_binary", "acp_command", "magpie_url_override"] as const) {
      const value = input[key]?.trim();
      if (value) clean[key] = value;
    }
    if (Array.isArray(input.agy_args) && input.agy_args.length > 0) clean.agy_args = input.agy_args.map(String).filter(Boolean);
    if (Array.isArray(input.acp_args) && input.acp_args.length > 0) clean.acp_args = input.acp_args.map(String);
    if (input.acp_env && Object.keys(input.acp_env).length > 0) clean.acp_env = Object.fromEntries(Object.entries(input.acp_env).filter(([, v]) => typeof v === "string"));
    const defaultImage = normalizeDefaultImageModel(input.default_image_model);
    if (defaultImage) clean.default_image_model = defaultImage;
    this.db.put("engine_settings", "default", clean);
    return clean;
  }

  async testConnection(input: ConnectionInput): Promise<ConnectionResult> {
    const started = Date.now();
    try {
      const prepared = this.prepareConnection(input);
      const res = await fetch(prepared.url, { headers: prepared.headers, signal: AbortSignal.timeout(6000) });
      let modelCount: number | undefined;
      if (res.ok) {
        const body = await res.json().catch(() => undefined) as { data?: unknown[] } | undefined;
        if (Array.isArray(body?.data)) modelCount = body.data.length;
      }
      return { ok: res.ok, status: res.status, latency_ms: Date.now() - started, ...(modelCount !== undefined ? { model_count: modelCount } : {}) };
    } catch (error) {
      return { ok: false, latency_ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async fetchModels(input: ConnectionInput): Promise<CustomModelConfig[]> {
    const prepared = this.prepareConnection(input);
    const res = await fetch(prepared.url, { headers: prepared.headers, signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error(`拉取模型失败：HTTP ${res.status}`);
    const body = await res.json() as { data?: Array<Record<string, unknown>> };
    const rows = Array.isArray(body.data) ? body.data : [];
    const existing = input.id ? this.getRecord(input.id)?.models ?? [] : [];
    const old = new Map(existing.map((item) => [item.id, item]));
    const fetched = rows.map((row) => {
      const id = typeof row.id === "string" ? row.id : "";
      const prior = old.get(id);
      const outputsImage = prior?.outputs_image ?? detectModelOutputsImage(row, id);
      return {
        id,
        ...(typeof row.display_name === "string" ? { label: row.display_name } : prior?.label ? { label: prior.label } : {}),
        enabled: prior?.enabled ?? true,
        reasoning: prior?.reasoning ?? Boolean(row.reasoning),
        reasoning_levels: prior?.reasoning_levels ?? [],
        supports_image: prior?.supports_image ?? true,
        ...(outputsImage !== undefined ? { outputs_image: outputsImage } : {}),
        ...((prior?.context_window ?? (typeof row.context_window === "number" ? row.context_window : undefined)) !== undefined ? { context_window: prior?.context_window ?? row.context_window as number } : {}),
      } as CustomModelConfig;
    }).filter((item) => item.id);
    if (fetched.length > 20) fetched.forEach((item, index) => { if (!old.has(item.id)) item.enabled = index < 10; });
    return fetched;
  }

  private prepareConnection(input: ConnectionInput): { url: string; headers: Record<string, string>; provider: CustomProviderRecord } {
    const saved = input.id ? this.getRecord(input.id) : undefined;
    if (input.id && !saved) throw new Error("供应商不存在");
    const provider: CustomProviderRecord = {
      ...(saved ?? { id: input.id ?? "unsaved", name: "临时供应商", enabled: true, protocol: input.protocol ?? "openai-chat", base_url: input.base_url ?? "", models: [], created_at: "", updated_at: "" }),
      ...Object.fromEntries(Object.entries(input).filter(([key, v]) => v !== undefined && !["api_key", "id"].includes(key))) as Partial<CustomProviderRecord>,
    } as CustomProviderRecord;
    validateUrl(provider.base_url);
    const key = input.api_key ?? (input.id ? this.getSecret(input.id) : undefined);
    const headers: Record<string, string> = { ...(provider.headers ?? {}) };
    if (provider.protocol === "anthropic-messages") {
      if (key) headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
    } else if (key) headers.authorization = `Bearer ${key}`;
    return { url: modelsUrl(provider), headers, provider };
  }

  private secrets(): Secrets {
    if (!existsSync(this.secretPath)) return {};
    try { return JSON.parse(readFileSync(this.secretPath, "utf8")) as Secrets; } catch { return {}; }
  }

  private writeSecrets(secrets: Secrets): void {
    if (Object.keys(secrets).length === 0) {
      if (existsSync(this.secretPath)) rmSync(this.secretPath);
    } else {
      writeFileSync(this.secretPath, JSON.stringify(secrets, null, 2), { mode: 0o600 });
      safeChmod(this.secretPath, 0o600);
    }
    this.syncRedaction();
  }

  private syncRedaction(): void {
    setRedactedSecrets(Object.values(this.secrets()).filter((key) => key.length >= 4));
  }
}

export interface ConnectionInput extends Partial<CustomProviderRecord> {
  id?: string;
  api_key?: string;
}

export interface ConnectionResult {
  ok: boolean;
  status?: number;
  latency_ms: number;
  model_count?: number;
  error?: string;
}

function validateUrl(url: string): void {
  if (!/^https?:\/\//.test(url.trim())) throw new Error("Base URL 必须以 http:// 或 https:// 开头");
}

export function hasVersionSuffix(base: string): boolean {
  return /\/v\d+(?:alpha|beta)?$/i.test(base);
}

function modelsUrl(provider: CustomProviderRecord): string {
  const base = provider.base_url.replace(/\/+$/, "");
  if (provider.protocol === "anthropic-messages") return `${base.endsWith("/v1") ? base.slice(0, -3) : base}/v1/models`;
  return `${hasVersionSuffix(base) ? base : `${base}/v1`}/models`;
}

function normalizeDefaultImageModel(raw: unknown): DefaultImageModelConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const source = obj.source === "magpie" || obj.source === "custom" ? obj.source : undefined;
  const model = typeof obj.model === "string" ? obj.model.trim() : "";
  const providerId = typeof obj.provider_id === "string" ? obj.provider_id.trim() : "";
  if (!source || !model) return undefined;
  if (source === "custom" && !providerId) return undefined;
  return { source, model, ...(providerId ? { provider_id: providerId } : {}) };
}

function detectModelOutputsImage(row: Record<string, unknown>, id: string): boolean | undefined {
  if (typeof row.outputs_image === "boolean") return row.outputs_image;
  const modalities = row.modalities && typeof row.modalities === "object" ? (row.modalities as Record<string, unknown>).output : undefined;
  const arch = row.architecture && typeof row.architecture === "object" ? (row.architecture as Record<string, unknown>).output_modalities : undefined;
  const lists = [row.output_modalities, modalities, arch];
  for (const list of lists) {
    if (Array.isArray(list) && list.map(String).includes("image")) return true;
  }
  return isKnownImageModelId(id) ? true : undefined;
}
