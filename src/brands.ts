import type { EngineName } from "./types.js";

export const BRAND_SLUGS = [
  "claudecode", "codex", "pi", "magpie", "antigravity",
  "anthropic", "claude", "openai", "gemini", "google", "deepseek", "zhipu", "qwen", "kimi", "doubao", "volcengine",
  "hunyuan", "wenxin", "minimax", "mistral", "meta", "xai", "ollama", "openrouter", "azureai", "bedrock", "cohere", "groq", "together",
  "devin", "qoder", "trae", "workbuddy", "cline", "opencode",
] as const;

export type BrandSlug = typeof BRAND_SLUGS[number];

const ENGINE_BRANDS: Partial<Record<EngineName, BrandSlug>> = {
  "claude-code": "claudecode",
  codex: "codex",
  pi: "pi",
  antigravity: "antigravity",
};

const PROVIDER_RULES: Array<[BrandSlug, string[]]> = [
  ["antigravity", ["antigravity", "agy"]],
  ["openrouter", ["openrouter"]],
  ["azureai", ["azure"]],
  ["bedrock", ["bedrock", "amazon-aws", "aws"]],
  ["anthropic", ["anthropic"]],
  ["claude", ["claude"]],
  ["openai", ["openai", "chatgpt", "gpt"]],
  ["gemini", ["gemini"]],
  ["google", ["google", "vertex"]],
  ["deepseek", ["deepseek", "深度求索"]],
  ["zhipu", ["zhipu", "智谱", "glm", "chatglm"]],
  ["qwen", ["qwen", "通义", "tongyi", "dashscope", "alibaba"]],
  ["kimi", ["kimi", "moonshot", "月之暗面"]],
  ["doubao", ["doubao", "豆包"]],
  ["volcengine", ["volcengine", "volcano", "火山", "bytedance", "字节"]],
  ["hunyuan", ["hunyuan", "混元", "tencent", "腾讯"]],
  ["wenxin", ["wenxin", "ernie", "baidu", "百度", "文心"]],
  ["minimax", ["minimax"]],
  ["mistral", ["mistral"]],
  ["meta", ["llama", "meta"]],
  ["xai", ["xai", "grok"]],
  ["ollama", ["ollama"]],
  ["cohere", ["cohere"]],
  ["groq", ["groq"]],
  ["together", ["together"]],
  ["devin", ["devin"]],
  ["qoder", ["qoder"]],
  ["trae", ["trae"]],
  ["workbuddy", ["workbuddy"]],
  ["cline", ["cline"]],
  ["opencode", ["opencode"]],
];

const MODEL_RULES: Array<[BrandSlug, string[]]> = [
  ["claude", ["claude"]],
  ["openai", ["gpt", "openai", "chatgpt", "o1", "o3", "o4", "codex"]],
  ["gemini", ["gemini"]],
  ["deepseek", ["deepseek"]],
  ["zhipu", ["glm", "zhipu", "chatglm"]],
  ["qwen", ["qwen"]],
  ["kimi", ["kimi", "moonshot"]],
  ["doubao", ["doubao"]],
  ["hunyuan", ["hunyuan"]],
  ["wenxin", ["wenxin", "ernie"]],
  ["minimax", ["minimax"]],
  ["mistral", ["mistral", "mixtral", "codestral"]],
  ["meta", ["llama"]],
  ["xai", ["grok"]],
];

function normalized(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/[ _]+/g, "-");
}

function matchRules(value: string | undefined, rules: Array<[BrandSlug, string[]]>): BrandSlug | undefined {
  const text = normalized(value);
  if (!text) return undefined;
  for (const [slug, tokens] of rules) {
    if (tokens.some((token) => text.includes(token))) return slug;
  }
  return undefined;
}

export function engineBrandSlug(engine: EngineName): BrandSlug | undefined {
  return ENGINE_BRANDS[engine];
}

export function providerBrandSlug(providerId?: string, providerLabel?: string): BrandSlug | undefined {
  return matchRules(providerId, PROVIDER_RULES) ?? matchRules(providerLabel, PROVIDER_RULES);
}

export function modelBrandSlug(model?: string, providerId?: string, providerLabel?: string, modelLabel?: string): BrandSlug | undefined {
  return matchRules(model, MODEL_RULES) ?? matchRules(modelLabel, MODEL_RULES) ?? providerBrandSlug(providerId, providerLabel);
}
