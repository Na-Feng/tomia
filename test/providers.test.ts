import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "../src/db.js";
import { PROVIDER_PRESETS, ProviderStore, compatibleEnginesForProvider, maskApiKey } from "../src/providers.js";
import { redact } from "../src/policy.js";
import { applyCustomProviderRouting } from "../src/credentials.js";
import { cleanup, makeRepo } from "./helpers.js";

after(cleanup);

test("provider presets and compatibility matrix cover native protocol combinations", () => {
  assert.equal(PROVIDER_PRESETS.length, 14);
  assert.ok(new Set(PROVIDER_PRESETS.map((p) => p.id)).size === 14);
  for (const preset of PROVIDER_PRESETS) {
    assert.match(preset.base_url, /^https?:\/\//);
    assert.ok(preset.models.length > 0);
    assert.ok(preset.models.every((m) => m.enabled && typeof m.id === "string"));
  }
  const openrouter = PROVIDER_PRESETS.find((p) => p.id === "openrouter")!;
  assert.deepEqual(compatibleEnginesForProvider(openrouter), ["claude-code", "codex", "pi"]);
  assert.deepEqual(compatibleEnginesForProvider({ protocol: "openai-chat" }), ["codex", "pi"]);
  assert.deepEqual(compatibleEnginesForProvider({ protocol: "openai-responses" }), ["codex", "pi"]);
  assert.deepEqual(compatibleEnginesForProvider({ protocol: "anthropic-messages" }), ["claude-code", "pi"]);
  assert.equal(maskApiKey("sk-test-123456789"), "sk-t••••6789");
});

test("ProviderStore stores secrets with 0600, redacts keys and preserves key on partial update", async () => {
  const root = await makeRepo("provider-store");
  const db = new Database(resolve(root, "state.db"));
  const store = new ProviderStore(db, resolve(root, ".tomia/runtime"));
  const secret = "custom-secret-key-123456";
  const saved = store.save({
    name: "测试供应商", protocol: "openai-chat", base_url: "https://api.example.com/v1", api_key: secret,
    models: [{ id: "alpha", enabled: true, reasoning: true, supports_image: false, context_window: 128000 }],
  });
  assert.equal(saved.has_key, true);
  assert.equal(saved.key_mask, maskApiKey(secret));
  const secretPath = resolve(root, ".tomia/runtime/provider-secrets.json");
  assert.equal(statSync(secretPath).mode & 0o777, 0o600);
  assert.equal(store.getSecret(saved.id), secret);
  assert.ok(!JSON.stringify(store.listSafe()).includes(secret));
  assert.throws(() => store.save({ name: "bad-header", protocol: "openai-chat", base_url: "https://api.example.com/v1", headers: { "x-api-key": "header-secret-123456" }, models: [] }), /请求头/);
  const withHeaders = store.save({ name: "headered", protocol: "openai-chat", base_url: "https://api.example.com/v1", headers: { "x-team": "research" }, models: [] });
  store.save({ id: withHeaders.id, name: "headered", protocol: "openai-chat", base_url: "https://api.example.com/v1", models: [] });
  assert.equal(store.getRecord(withHeaders.id)?.headers?.["x-team"], "research");
  assert.equal(store.listSafe().find((item) => item.id === withHeaders.id)?.headers?.["x-team"], "research");
  assert.equal(redact(`failed with ${secret}`), "failed with [REDACTED]");

  const updated = store.save({
    id: saved.id, name: "改名供应商", protocol: "openai-chat", base_url: "https://api.example.com/v1", models: [],
  });
  assert.equal(store.getSecret(saved.id), secret);
  assert.equal(updated.name, "改名供应商");
  assert.throws(() => store.save({ name: "bad", protocol: "openai-chat", base_url: "ftp://bad", models: [] }), /http:\/\/|https:\/\//);
  store.delete(saved.id);
  assert.equal(store.getRecord(saved.id), undefined);
  assert.equal(store.getSecret(saved.id), undefined);
  db.close();
});
test("custom provider routing isolates engine homes and never writes user home", async () => {
  const root = await makeRepo("provider-routing");
  const runtime = resolve(root, ".tomia/runtime");
  const home = resolve(root, "home");
  mkdirSync(home, { recursive: true });
  const provider = {
    id: "cp-test/1", name: "双协议", protocol: "openai-chat" as const,
    base_url: "https://api.example.com/v1/", anthropic_base_url: "https://api.example.com/anthropic/v1/",
  };
  const claude = applyCustomProviderRouting({ runtime, engine: "claude-code", provider, apiKey: "secret-custom", model: "alpha", env: {} });
  assert.equal(claude.env.ANTHROPIC_BASE_URL, "https://api.example.com/anthropic");
  assert.equal(claude.env.ANTHROPIC_API_KEY, "secret-custom");
  assert.equal(claude.env.ANTHROPIC_AUTH_TOKEN, "secret-custom");
  assert.equal(claude.model, "alpha");

  const codex = applyCustomProviderRouting({ runtime, engine: "codex", provider, apiKey: "secret-custom", model: "alpha", env: {} });
  assert.ok(codex.env.CODEX_HOME?.includes("codex-custom-cp-test-1"));
  assert.equal(codex.env.TOMIA_CUSTOM_API_KEY, "secret-custom");
  const toml = readFileSync(resolve(codex.env.CODEX_HOME!, "config.toml"), "utf8");
  assert.match(toml, /model_provider = "custom"/);
  assert.match(toml, /wire_api = "chat"/);
  assert.match(toml, /base_url = "https:\/\/api\.example\.com\/v1"/);

  const responses = applyCustomProviderRouting({ runtime, engine: "codex", provider: { ...provider, protocol: "openai-responses" }, env: {} });
  assert.match(readFileSync(resolve(responses.env.CODEX_HOME!, "config.toml"), "utf8"), /wire_api = "responses"/);
  assert.throws(() => applyCustomProviderRouting({ runtime, engine: "codex", provider: { ...provider, protocol: "anthropic-messages" }, env: {} }), /不兼容 Codex/);
  assert.throws(() => applyCustomProviderRouting({ runtime, engine: "claude-code", provider: { ...provider, anthropic_base_url: undefined }, env: {} }), /缺少 Anthropic Messages/);

  const pi = applyCustomProviderRouting({ runtime, engine: "pi", provider: { ...provider, models: [{ id: "alpha", reasoning: false, supports_image: false, context_window: 64000 }] }, apiKey: "secret-custom", model: "alpha", env: {} });
  assert.equal(pi.model, "custom_cp-test-1/alpha");
  const piModels = JSON.parse(readFileSync(resolve(pi.env.TOMIA_AGENT_DIR!, "models.json"), "utf8")) as { providers: Record<string, { api: string; apiKey?: string }> };
  assert.equal(piModels.providers["custom_cp-test-1"]?.api, "openai-completions");
  assert.equal(piModels.providers["custom_cp-test-1"]?.apiKey, "secret-custom");
  const piModel = (piModels.providers["custom_cp-test-1"] as unknown as { models: Array<{ reasoning: boolean; input: string[]; contextWindow: number }> }).models[0]!;
  assert.equal(piModel.reasoning, false);
  assert.deepEqual(piModel.input, ["text"]);
  assert.equal(piModel.contextWindow, 64000);
  const versioned = { id: "cp-zhipu", name: "智谱", protocol: "openai-chat" as const, base_url: "https://open.bigmodel.cn/api/paas/v4" };
  const codexV = applyCustomProviderRouting({ runtime, engine: "codex", provider: versioned, env: {} });
  assert.match(readFileSync(resolve(codexV.env.CODEX_HOME!, "config.toml"), "utf8"), /base_url = "https:\/\/open\.bigmodel\.cn\/api\/paas\/v4"/);
  const piV = applyCustomProviderRouting({ runtime, engine: "pi", provider: versioned, model: "glm-4.6", env: {} });
  const piVJson = JSON.parse(readFileSync(resolve(piV.env.TOMIA_AGENT_DIR!, "models.json"), "utf8")) as { providers: Record<string, { baseUrl: string }> };
  assert.equal(piVJson.providers["custom_cp-zhipu"]?.baseUrl, "https://open.bigmodel.cn/api/paas/v4");
  const piA = applyCustomProviderRouting({ runtime, engine: "pi", provider: { id: "cp-ant", name: "a", protocol: "anthropic-messages" as const, base_url: "https://api.anthropic.com" }, model: "claude", env: {} });
  const piAJson = JSON.parse(readFileSync(resolve(piA.env.TOMIA_AGENT_DIR!, "models.json"), "utf8")) as { providers: Record<string, { baseUrl: string; api: string }> };
  assert.equal(piAJson.providers["custom_cp-ant"]?.baseUrl, "https://api.anthropic.com");
  assert.equal(piAJson.providers["custom_cp-ant"]?.api, "anthropic-messages");
  assert.deepEqual(readdirSync(home), []);
});
