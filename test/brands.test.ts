import { test } from "node:test";
import assert from "node:assert/strict";
import { engineBrandSlug, modelBrandSlug, providerBrandSlug } from "../src/brands.js";

test("resolves coding engine brand slugs", () => {
  assert.equal(engineBrandSlug("claude-code"), "claudecode");
  assert.equal(engineBrandSlug("codex"), "codex");
  assert.equal(engineBrandSlug("pi"), "pi");
  assert.equal(engineBrandSlug("antigravity"), "antigravity");
  assert.equal(engineBrandSlug("acp"), undefined);
});

test("resolves configured provider brand slugs from ids and display labels", () => {
  assert.equal(providerBrandSlug("zhipu"), "zhipu");
  assert.equal(providerBrandSlug("antigravity"), "antigravity");
  assert.equal(providerBrandSlug("qoder-cn"), "qoder");
  assert.equal(providerBrandSlug("clinepass", "ClinePass"), "cline");
  assert.equal(providerBrandSlug("opencode-zen-free"), "opencode");
  assert.equal(providerBrandSlug("custom", "Zhipu GLM"), "zhipu");
  assert.equal(providerBrandSlug("any", "any claude"), "claude");
  assert.equal(providerBrandSlug("127-0-0-1-15721", "127.0.0.1:15721"), undefined);
});

test("prefers model-family brand slugs for model rows and falls back to providers", () => {
  assert.equal(modelBrandSlug("claude/claude-sonnet-5", "custom"), "claude");
  assert.equal(modelBrandSlug("openai/gpt-5", "custom"), "openai");
  assert.equal(modelBrandSlug("google/gemini-3-pro", "vertexai"), "gemini");
  assert.equal(modelBrandSlug("deepseek/deepseek-v4-pro", "magpie"), "deepseek");
  assert.equal(modelBrandSlug("glm-5", "custom"), "zhipu");
  assert.equal(modelBrandSlug("unknown-model", "deepseek"), "deepseek");
  assert.equal(modelBrandSlug("qoder/abc", "qoder", undefined, "Qwen3.8-Flash"), "qwen");
});
