import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ArtifactStore } from "../src/artifacts.js";
import { ApprovalManager, isNonMutatingImageTool, isReadOnlyToolName } from "../src/approvals.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code.js";
import { handleCodexServerRequest } from "../src/adapters/codex.js";
import { PiAdapter, selectPiToolNames } from "../src/adapters/pi.js";
import { AsyncQueue } from "../src/adapters/util.js";
import { loadConfigOrDefault } from "../src/config.js";
import { Database } from "../src/db.js";
import { buildFusionLeadSystemPrompt, IMAGE_GENERATION_GUIDANCE } from "../src/fusion-prompts.js";
import { isAllowedImageFetchUrl } from "../src/image-gen.js";
import { ImageToolService } from "../src/image-service.js";
import { Logger } from "../src/log.js";
import { McpGateway } from "../src/mcp.js";
import { ProviderStore } from "../src/providers.js";
import { buildInteractiveSessionSpec } from "../src/thread-utils.js";
import { classifyTool, extractToolStartMeta } from "../src/tool-meta.js";
import type { EngineEvent, ImageAttachment, ResolvedImageAttachment, ThreadRecord, WorkerRecord } from "../src/types.js";
import { cleanup, makeOrchestrator, makeRepo, writePipeline } from "./helpers.js";

const SAMPLE_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const SAMPLE_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

async function startMockServer(handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void Promise.resolve(handler(req, res, Buffer.concat(chunks))).catch((err) => {
        if (!res.headersSent) res.writeHead(500).end(String(err));
      });
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock server missing port");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

function makeHarness(root: string) {
  const runtime = resolve(root, ".tomia/runtime");
  const logs = resolve(runtime, "logs");
  const artifactsDir = resolve(runtime, "artifacts");
  mkdirSync(logs, { recursive: true });
  mkdirSync(artifactsDir, { recursive: true });
  const db = new Database(resolve(runtime, "state.db"));
  const log = new Logger(logs);
  const artifacts = new ArtifactStore(artifactsDir, db);
  const providers = new ProviderStore(db, runtime);
  const config = loadConfigOrDefault(root);
  return { db, log, artifacts, providers, config, runtime };
}

function putWorker(db: Database, root: string, overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  const worker: WorkerRecord = {
    id: overrides.id ?? "w-img-1",
    run_id: overrides.run_id ?? "interactive",
    role: overrides.role ?? "interactive",
    engine: overrides.engine ?? "claude-code",
    status: "RUNNING",
    worktree: root,
    sandbox: "L1",
    read_only: false,
    permission_mode: "ask",
    compacted_count: 0,
    leases: {},
    ...overrides,
  };
  db.put("worker", worker.id, worker);
  return worker;
}

after(async () => { await cleanup(); });

test("ImageToolService lists custom and Magpie image models, honors default_image_model, and redacts secrets", async () => {
  const root = await makeRepo("img-catalog");
  const { db, log, artifacts, providers, config } = makeHarness(root);
  try {
    const custom = providers.save({
      name: "团队图像网关",
      protocol: "openai-chat",
      base_url: "https://api.example.com/v3",
      api_key: "sk-super-secret-image-key-12345",
      models: [
        { id: "chat-only", enabled: true, supports_image: true, outputs_image: false },
        { id: "my-art-v2", label: "自研画师 v2", enabled: true, outputs_image: true },
        { id: "flux-pro", enabled: true },
        { id: "dall-e-3", enabled: true, outputs_image: false },
        { id: "disabled-img", enabled: false, outputs_image: true },
      ],
    });
    providers.save({
      name: "Anthropic Only",
      protocol: "anthropic-messages",
      base_url: "https://api.anthropic.com",
      models: [{ id: "claude-art", enabled: true, outputs_image: true }],
    });
    providers.saveEngineSettings({
      default_image_model: { source: "magpie", provider_id: "magpie", model: "gemini-2.5-flash-image" },
    });

    const service = new ImageToolService({
      db, artifacts, providers, log,
      getPolicy: () => config.policy,
      getWorker: (id) => db.get<WorkerRecord>("worker", id),
      resolveMagpie: () => ({
        baseUrl: "http://127.0.0.1:3425",
        models: [
          { id: "gpt-5.2", label: "GPT-5.2", provider_id: "openai", source: "magpie", reasoning: true, reasoning_levels: [], supports_image: true },
          { id: "gemini-2.5-flash-image", label: "Gemini Flash Image", provider_id: "google", source: "magpie", reasoning: false, reasoning_levels: [], supports_image: true, outputs_image: true },
        ],
      }),
    });

    const catalog = await service.listModels();
    assert.deepEqual(catalog.models.map((m) => `${m.source}:${m.provider_id}:${m.model_id}`), [
      `custom:${custom.id}:my-art-v2`,
      `custom:${custom.id}:flux-pro`,
      "magpie:magpie:gemini-2.5-flash-image",
    ]);
    assert.deepEqual(catalog.default_model, { source: "magpie", provider_id: "magpie", model_id: "gemini-2.5-flash-image" });
    assert.equal(catalog.models.find((m) => m.model_id === "gemini-2.5-flash-image")?.is_default, true);
    assert.equal(JSON.stringify(catalog).includes("sk-super-secret"), false);
  } finally {
    db.close();
  }
});

test("ProviderStore.fetchModels auto-detects outputs_image and preserves existing user overrides", async () => {
  const root = await makeRepo("img-fetch-models");
  const { db, providers } = makeHarness(root);
  const mock = await startMockServer((req, res) => {
    assert.equal(req.url, "/v1/models");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: [
        { id: "gpt-5.2" },
        { id: "custom-painter", modalities: { input: ["text"], output: ["image"] } },
        { id: "seedream-4-0" },
        { id: "override-off", outputs_image: true },
      ],
    }));
  });
  try {
    const saved = providers.save({
      name: "Mock Provider",
      protocol: "openai-chat",
      base_url: `${mock.baseUrl}/v1`,
      models: [{ id: "override-off", enabled: true, outputs_image: false }],
    });
    const fetched = await providers.fetchModels({ id: saved.id });
    assert.equal(fetched.find((m) => m.id === "gpt-5.2")?.outputs_image, undefined);
    assert.equal(fetched.find((m) => m.id === "custom-painter")?.outputs_image, true);
    assert.equal(fetched.find((m) => m.id === "seedream-4-0")?.outputs_image, true);
    assert.equal(fetched.find((m) => m.id === "override-off")?.outputs_image, false);
  } finally {
    await mock.close();
    db.close();
  }
});

test("ImageToolService generates via custom provider, falls back endpoints, edits latest/workspace images, and deduplicates concurrent calls", async () => {
  const root = await makeRepo("img-e2e");
  const { db, log, artifacts, providers, config } = makeHarness(root);
  const worker = putWorker(db, root, { id: "w-gen", read_only: false });
  let genHits = 0;
  let lastAuth = "";
  let lastHeader = "";
  let lastEditUrl = "";
  let lastEditContentType = "";
  let lastGenSize = "";

  const mock = await startMockServer(async (req, res, body) => {
    lastAuth = String(req.headers.authorization ?? "");
    lastHeader = String(req.headers["x-team"] ?? "");
    if (req.url === "/api/v3/images/generations") {
      genHits++;
      const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      lastGenSize = String(parsed.size ?? "");
      if (parsed.model === "fallback-art") {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not supported" }));
        return;
      }
      await new Promise((r) => setTimeout(r, 40));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: SAMPLE_PNG.toString("base64"), revised_prompt: "a neon cat" }] }));
      return;
    }
    if (req.url === "/api/v3/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: "Done!", images: [{ url: "/files/out.png" }] } }],
      }));
      return;
    }
    if (req.url === "/files/out.png") {
      res.writeHead(200, { "content-type": "image/png" }).end(SAMPLE_PNG);
      return;
    }
    if (req.url === "/api/v3/images/edits") {
      lastEditUrl = req.url;
      lastEditContentType = String(req.headers["content-type"] ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: SAMPLE_PNG.toString("base64") }] }));
      return;
    }
    res.writeHead(404).end();
  });

  try {
    const provider = providers.save({
      name: "Ark Gateway",
      protocol: "openai-chat",
      base_url: `${mock.baseUrl}/api/v3`,
      api_key: "sk-ark-test-key",
      headers: { "x-team": "design" },
      models: [
        { id: "seedream-4", enabled: true, outputs_image: true },
        { id: "fallback-art", enabled: true, outputs_image: true },
      ],
    });
    const attached = artifacts.putImage(SAMPLE_PNG, "user", "ref.png");
    const recent: ResolvedImageAttachment[] = [{ ...attached, local_path: artifacts.pathFor(attached.uri) }];
    const sideChannelImages: ImageAttachment[] = [];
    const phases: string[] = [];

    const service = new ImageToolService({
      db, artifacts, providers, log,
      getPolicy: () => config.policy,
      getWorker: (id) => db.get<WorkerRecord>("worker", id),
      resolveMagpie: () => undefined,
      resolveRecentImages: () => recent,
      onStarted: () => phases.push("start"),
      onFinished: () => phases.push("end"),
      onGeneratedImages: (_workerId, imgs) => sideChannelImages.push(...imgs),
    });

    // 1. Concurrent identical calls deduplicate to 1 upstream request
    const [r1, r2] = await Promise.all([
      service.generate(worker.id, { prompt: "赛博朋克猫", aspect_ratio: "16:9", save_path: "out/cat.png" }),
      service.generate(worker.id, { prompt: "赛博朋克猫", aspect_ratio: "16:9", save_path: "out/cat.png" }),
    ]);
    assert.equal(genHits, 1);
    assert.equal(lastAuth, "Bearer sk-ark-test-key");
    assert.equal(lastHeader, "design");
    assert.equal(lastGenSize, "1536x1024");
    assert.equal(r1.images.length, 1);
    assert.equal(r2.images[0]?.uri, r1.images[0]?.uri);
    assert.equal(r1.saved_path, "out/cat.png");
    assert.equal(existsSync(resolve(root, "out/cat.png")), true);
    assert.equal(sideChannelImages.length, 1);
    assert.deepEqual(phases, ["start", "end"]);
    // Lightweight JSON result without raw base64 payload
    assert.equal(JSON.stringify(r1).includes(SAMPLE_PNG.toString("base64")), false);

    // 2. Fallback from /images/generations (404) -> /chat/completions + relative URL fetch
    const fallback = await service.generate(worker.id, { prompt: "水彩风景", model: "fallback-art", provider_id: provider.id });
    assert.equal(fallback.images.length, 1);
    assert.equal(fallback.text, "Done!");

    // 3. Edit mode using "latest" + workspace file -> multipart /images/edits
    writeFileSync(resolve(root, "local-ref.png"), SAMPLE_PNG);
    const edited = await service.generate(worker.id, {
      prompt: "把背景换成雪山",
      model: "seedream-4",
      mode: "edit",
      input_images: ["latest", "local-ref.png"],
    });
    assert.equal(edited.mode, "edit");
    assert.equal(edited.images.length, 1);
    assert.equal(lastEditUrl, "/api/v3/images/edits");
    assert.match(lastEditContentType, /multipart\/form-data/i);
  } finally {
    await mock.close();
    db.close();
  }
});

test("ImageToolService and URL fetcher enforce path, read-only, policy, and SSRF security boundaries", async () => {
  const root = await makeRepo("img-security");
  const { db, log, artifacts, providers, config } = makeHarness(root);
  const roWorker = putWorker(db, root, { id: "w-ro", read_only: true });
  const rwWorker = putWorker(db, root, { id: "w-rw", read_only: false });

  const mock = await startMockServer((req, res) => {
    if (req.url === "/v1/images/generations") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: SAMPLE_PNG.toString("base64") }] }));
      return;
    }
    res.writeHead(404).end();
  });

  try {
    providers.save({
      name: "Safe Mock",
      protocol: "openai-chat",
      base_url: `${mock.baseUrl}/v1`,
      models: [{ id: "gpt-image-1", enabled: true, outputs_image: true }],
    });
    const service = new ImageToolService({
      db, artifacts, providers, log,
      getPolicy: () => config.policy,
      getWorker: (id) => db.get<WorkerRecord>("worker", id),
      resolveMagpie: () => undefined,
      resolveRecentImages: () => [],
    });

    // Read-only standalone/plan worker CAN generate images without save_path
    const ok = await service.generate(roWorker.id, { prompt: "简约图标" });
    assert.equal(ok.images.length, 1);

    // Read-only worker CANNOT save_path
    await assert.rejects(() => service.generate(roWorker.id, { prompt: "图标", save_path: "a.png" }), /只读模式/);

    // Traversal in save_path and input_images rejected
    await assert.rejects(() => service.generate(rwWorker.id, { prompt: "图标", save_path: "../escape.png" }), /工作区内/);
    await assert.rejects(() => service.generate(rwWorker.id, { prompt: "图标", save_path: ".tomia/hack.png" }), /受保护路径/);
    await assert.rejects(() => service.generate(rwWorker.id, { prompt: "改图", input_images: ["../secret.png"] }), /越界/);

    // Edit mode without any reference image throws clearly
    await assert.rejects(() => service.generate(rwWorker.id, { prompt: "改背景", mode: "edit" }), /未找到可编辑的参考图/);

    // SSRF & credentialed URL boundary checks
    assert.equal(isAllowedImageFetchUrl("https://cdn.example.com/a.png"), true);
    assert.equal(isAllowedImageFetchUrl("http://127.0.0.1:8080/a.png"), false);
    assert.equal(isAllowedImageFetchUrl("https://127.0.0.1/a.png"), false);
    assert.equal(isAllowedImageFetchUrl("https://169.254.169.254/latest/meta-data"), false);
    assert.equal(isAllowedImageFetchUrl("https://10.0.0.1/a.png"), false);
    assert.equal(isAllowedImageFetchUrl("https://localhost/a.png"), false);
    assert.equal(isAllowedImageFetchUrl("https://box.internal/a.png"), false);
    assert.equal(isAllowedImageFetchUrl("https://user:pass@cdn.example.com/a.png"), false);
    assert.equal(isAllowedImageFetchUrl("http://127.0.0.1:8080/files/a.png", "http://127.0.0.1:8080"), true);
  } finally {
    await mock.close();
    db.close();
  }
});

test("MCP Gateway exposes list_image_models and generate_image over loopback HTTP with Bearer auth", async () => {
  const root = await makeRepo("img-mcp");
  writePipeline(root);
  const { orchestrator, db } = makeOrchestrator(root);
  const providers = new ProviderStore(db, resolve(root, ".tomia/runtime"));
  const log = new Logger(resolve(root, ".tomia/runtime/logs"));
  const mock = await startMockServer((req, res) => {
    if (req.url === "/v1/images/generations") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: SAMPLE_PNG.toString("base64") }] }));
      return;
    }
    res.writeHead(404).end();
  });

  const imageService = new ImageToolService({
    db, artifacts: orchestrator.artifacts, providers, log,
    getPolicy: () => orchestrator.getConfig().policy,
    getWorker: (id) => orchestrator.getWorker(id),
    resolveMagpie: () => undefined,
  });
  const gateway = new McpGateway(orchestrator, log, { imageService });
  try {
    providers.save({
      name: "MCP Mock",
      protocol: "openai-chat",
      base_url: `${mock.baseUrl}/v1`,
      models: [{ id: "gpt-image-1", enabled: true, outputs_image: true }],
    });
    const worker = putWorker(db, root, { id: "w-mcp", role: "interactive", read_only: true });
    const mcpUrl = await gateway.start();
    orchestrator.setMcpUrl(mcpUrl, (token) => gateway.revoke(token));
    const issued = orchestrator.issueInteractiveMcp(worker.id)!;
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${issued.mcpToken}`,
    };
    const parseMcp = async (res: Response) => {
      const raw = await res.text();
      if (raw.includes("data: ")) {
        const line = raw.split("\n").find((l) => l.startsWith("data: "));
        return JSON.parse((line ?? "").slice(6)) as Record<string, unknown>;
      }
      return JSON.parse(raw) as Record<string, unknown>;
    };

    const initRes = await fetch(mcpUrl, {
      method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get("mcp-session-id") ?? "";
    const sessionHeaders = { ...headers, ...(sessionId ? { "mcp-session-id": sessionId } : {}) };

    const listRes = await fetch(mcpUrl, {
      method: "POST", headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const listBody = await parseMcp(listRes) as { result?: { tools?: Array<{ name: string }> } };
    const toolNames = (listBody.result?.tools ?? []).map((t) => t.name);
    assert.equal(toolNames.includes("list_image_models"), true);
    assert.equal(toolNames.includes("generate_image"), true);

    const callList = await fetch(mcpUrl, {
      method: "POST", headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_image_models", arguments: {} } }),
    });
    const callListBody = await parseMcp(callList) as { result?: { content?: Array<{ text: string }> } };
    const parsedCatalog = JSON.parse(callListBody.result?.content?.[0]?.text ?? "{}") as { models?: Array<{ model_id: string }> };
    assert.equal(parsedCatalog.models?.[0]?.model_id, "gpt-image-1");

    const callGen = await fetch(mcpUrl, {
      method: "POST", headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "generate_image", arguments: { prompt: "星空海报" } } }),
    });
    const callGenBody = await parseMcp(callGen) as { result?: { content?: Array<{ type: string; text?: string }> } };
    assert.equal(callGenBody.result?.content?.length, 1);
    assert.equal(callGenBody.result?.content?.[0]?.type, "text");
    const genPayload = JSON.parse(callGenBody.result?.content?.[0]?.text ?? "{}") as { images?: Array<{ uri: string; markdown: string }> };
    assert.equal(genPayload.images?.length, 1);
    assert.match(genPayload.images?.[0]?.markdown ?? "", /^!\[.*\]\(\/api\/artifact\/raw\?uri=/);
  } finally {
    await gateway.close();
    await mock.close();
    db.close();
  }
});

test("Permissions, Pi tools, Claude preTool, prompts, and tool metadata support image tools across read-only and write modes", async () => {
  const root = await makeRepo("img-wiring");
  const { db, config, runtime } = makeHarness(root);
  try {
    // 1. Read-only / non-mutating tool detection
    assert.equal(isReadOnlyToolName("mcp__tomia__list_image_models"), true);
    assert.equal(isReadOnlyToolName("list_image_models"), true);
    assert.equal(isNonMutatingImageTool("mcp__tomia__generate_image", { prompt: "cat" }), true);
    assert.equal(isNonMutatingImageTool("mcp__tomia__generate_image", { prompt: "cat", save_path: "cat.png" }), false);

    // 2. ApprovalManager allows standalone read_only image generation without save_path, denies with save_path
    const roWorker = putWorker(db, root, { id: "w-standalone", role: "interactive", read_only: true });
    const approvals = new ApprovalManager(db, config.policy, {
      worker: (id) => db.get<WorkerRecord>("worker", id),
      enqueueLeadMessage: () => undefined,
      onPending: () => undefined,
      onDecision: () => undefined,
    }, () => undefined);
    const listDecision = await approvals.request(roWorker.id, { requestId: "r1", kind: "permission", detail: { name: "mcp__tomia__list_image_models", input: {} } });
    assert.equal(listDecision.approved, true);
    const genDecision = await approvals.request(roWorker.id, { requestId: "r2", kind: "permission", detail: { name: "mcp__tomia__generate_image", input: { prompt: "cat" } } });
    assert.equal(genDecision.approved, true);
    const saveDecision = await approvals.request(roWorker.id, { requestId: "r3", kind: "permission", detail: { name: "mcp__tomia__generate_image", input: { prompt: "cat", save_path: "cat.png" } } });
    assert.equal(saveDecision.approved, false);

    // 3. ClaudeCodeAdapter preTool hook allows non-mutating generate_image in read_only standalone mode
    const claude = new ClaudeCodeAdapter();
    const claudeState = { spec: { sessionId: "s1", workerId: "w-standalone", role: "interactive", cwd: root, access: "read_only" as const, sandbox: "L1" as const, systemPrompt: "", env: {} } };
    const preTool = (claude as unknown as { preTool: (s: unknown, h: unknown) => Promise<Record<string, unknown>> }).preTool.bind(claude);
    assert.deepEqual(await preTool(claudeState, { hook_event_name: "PreToolUse", tool_name: "mcp__tomia__list_image_models", tool_input: {} }), {});
    assert.deepEqual(await preTool(claudeState, { hook_event_name: "PreToolUse", tool_name: "mcp__tomia__generate_image", tool_input: { prompt: "cat" } }), {});
    const deniedHook = await preTool(claudeState, { hook_event_name: "PreToolUse", tool_name: "mcp__tomia__generate_image", tool_input: { prompt: "cat", save_path: "cat.png" } });
    assert.equal((deniedHook as { hookSpecificOutput?: { permissionDecision?: { behavior?: string } } }).hookSpecificOutput?.permissionDecision?.behavior, "deny");

    // 4. Pi tool selection & hot-swap preserves image tools and update_plan when configured
    assert.deepEqual(selectPiToolNames("interactive", false, true), ["artifact_get", "ask_user", "update_plan", "list_image_models", "generate_image"]);
    assert.deepEqual(selectPiToolNames("fusion:lead", true, true), ["artifact_get", "ask_user", "update_plan", "sidekick_run", "list_image_models", "generate_image"]);
    assert.deepEqual(selectPiToolNames("assistant", false, true), ["artifact_get", "ask_user", "update_plan", "list_image_models", "generate_image"]);

    const pi = new PiAdapter();
    const toolSets: string[][] = [];
    const piState = {
      spec: {
        sessionId: "p1", cwd: root, env: {}, model: "m1", access: "write" as const,
        imageTools: { listModels: async () => ({ models: [] }), generate: async () => ({ model: "m", provider_id: "p", provider_name: "p", source: "custom" as const, mode: "generate" as const, images: [], note: "" }) },
      },
      events: new AsyncQueue<EngineEvent>(),
      session: { setThinkingLevel: () => undefined, setActiveToolsByName: (tools: string[]) => { toolSets.push(tools); } },
    };
    (pi as unknown as { states: Map<string, unknown> }).states.set("p1", piState);
    assert.equal(await pi.updateConfig!({ sessionId: "p1" }, { access: "read_only" }), true);
    assert.equal(toolSets[0]?.includes("generate_image"), true);
    assert.equal(toolSets[0]?.includes("list_image_models"), true);

    // 5. Interactive & Fusion system prompts include image generation/editing guidance
    const thread: ThreadRecord = {
      id: "th-1", title: "chat", engine: "claude-code", workspace_mode: "none", cwd: root, base_commit: "",
      worker_id: "w-1", status: "IDLE", created_at: "", updated_at: "",
    };
    const spec = buildInteractiveSessionSpec(thread, { runtime, projectRoot: root, environment: config.environment });
    assert.equal(spec.systemPrompt.includes(IMAGE_GENERATION_GUIDANCE), true);
    assert.equal(buildFusionLeadSystemPrompt(root, "standard").includes(IMAGE_GENERATION_GUIDANCE), true);

    // 6. Tool metadata classification & summaries
    assert.equal(classifyTool("mcp__tomia__generate_image"), "image");
    assert.equal(classifyTool("mcp:tomia:list_image_models"), "image");
    assert.equal(extractToolStartMeta("mcp__tomia__list_image_models", {}, root).summary, "查询可用生图模型");
    assert.equal(extractToolStartMeta("generate_image", { prompt: "赛博朋克猫" }, root).summary, "生成图片: 赛博朋克猫");
    assert.equal(extractToolStartMeta("generate_image", { prompt: "换雪山背景", mode: "edit" }, root).summary, "编辑图片: 换雪山背景");
  } finally {
    db.close();
  }
});

test("Codex MCP generate_image elicitation auto-approves in auto mode and for non-mutating calls, and prompts cleanly in ask mode with save_path", async () => {
  const root = await makeRepo("img-codex-approval");
  const { db, config } = makeHarness(root);
  try {
    const autoWorker = putWorker(db, root, { id: "w-auto", role: "interactive", read_only: false, permission_mode: "auto" });
    const askWorker = putWorker(db, root, { id: "w-ask", role: "interactive", read_only: false, permission_mode: "ask" });
    const roWorker = putWorker(db, root, { id: "w-ro", role: "interactive", read_only: true, permission_mode: "ask" });
    const pendingKinds: string[] = [];
    const approvals = new ApprovalManager(db, config.policy, {
      worker: (id) => db.get<WorkerRecord>("worker", id),
      enqueueLeadMessage: () => undefined,
      onPending: (record) => { pendingKinds.push(record.kind); },
      onDecision: () => undefined,
    }, () => undefined);

    const requestFor = (workerId: string, tool: string, toolParams: Record<string, unknown>) =>
      handleCodexServerRequest(
        (requestId, kind, detail) => approvals.request(workerId, { requestId, kind, detail }),
        "mcpServer/elicitation/request",
        {
          threadId: "thr-1",
          turnId: "turn-1",
          serverName: "tomia",
          mode: "form",
          message: `Allow the tomia MCP server to run tool "${tool}"?`,
          requestedSchema: { type: "object", properties: {} },
          _meta: { codex_approval_kind: "mcp_tool_call", tool_params: toolParams },
        },
      );

    assert.deepEqual(await requestFor(autoWorker.id, "generate_image", { prompt: "icon" }), { action: "accept", content: {} });
    assert.deepEqual(await requestFor(autoWorker.id, "generate_image", { prompt: "icon", save_path: "icon.png" }), { action: "accept", content: {} });
    assert.deepEqual(await requestFor(askWorker.id, "generate_image", { prompt: "icon" }), { action: "accept", content: {} });
    assert.deepEqual(await requestFor(roWorker.id, "generate_image", { prompt: "icon" }), { action: "accept", content: {} });
    assert.deepEqual(await requestFor(roWorker.id, "list_image_models", {}), { action: "accept", content: {} });
    assert.deepEqual(await requestFor(roWorker.id, "generate_image", { prompt: "icon", save_path: "icon.png" }), { action: "decline" });
    assert.equal(approvals.pending().length, 0);

    const pendingAsk = requestFor(askWorker.id, "generate_image", { prompt: "icon", save_path: "icon.png" });
    await new Promise((r) => setTimeout(r, 10));
    const pending = approvals.pending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.kind, "permission");
    assert.deepEqual(pendingKinds, ["permission"]);
    approvals.decide(pending[0]!.id, { approved: true }, "web");
    assert.deepEqual(await pendingAsk, { action: "accept", content: {} });
  } finally {
    db.close();
  }
});

test("ImageToolService and MCP Gateway forward output_format, frame_count, and frame_duration_ms for GIF generation and edits", async () => {
  const root = await makeRepo("img-gif");
  writePipeline(root);
  const { orchestrator, db } = makeOrchestrator(root);
  const providers = new ProviderStore(db, resolve(root, ".tomia/runtime"));
  const log = new Logger(resolve(root, ".tomia/runtime/logs"));
  const genRequests: Array<Record<string, unknown>> = [];
  const editBodies: string[] = [];
  let chatHits = 0;

  const mock = await startMockServer((req, res, body) => {
    if (req.url === "/v1/images/generations") {
      const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      genRequests.push(parsed);
      if (parsed.prompt === "fail-gif") {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "GIF preview not enabled" } }));
        return;
      }
      const bytes = parsed.output_format === "gif" ? SAMPLE_GIF : SAMPLE_PNG;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: bytes.toString("base64") }] }));
      return;
    }
    if (req.url === "/v1/images/edits") {
      editBodies.push(body.toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: SAMPLE_GIF.toString("base64") }] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      chatHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "should not fallback" } }] }));
      return;
    }
    res.writeHead(404).end();
  });

  const imageService = new ImageToolService({
    db, artifacts: orchestrator.artifacts, providers, log,
    getPolicy: () => orchestrator.getConfig().policy,
    getWorker: (id) => orchestrator.getWorker(id),
    resolveMagpie: () => undefined,
  });
  const gateway = new McpGateway(orchestrator, log, { imageService });
  try {
    providers.save({
      name: "OpenAI Image Mock",
      protocol: "openai-chat",
      base_url: `${mock.baseUrl}/v1`,
      models: [
        { id: "gpt-image-2.6-sunburst", enabled: true, outputs_image: true },
        { id: "seedream-4", enabled: true, outputs_image: true },
      ],
    });
    const worker = putWorker(db, root, { id: "w-gif", role: "interactive", read_only: false });

    // 1. GPT Image GIF generation omits response_format and forwards GIF options
    const gifRes = await imageService.generate(worker.id, {
      prompt: "a monkey lifting a glowing lantern",
      model: "gpt-image-2.6-sunburst",
      output_format: "gif",
      frame_count: 9,
      frame_duration_ms: 200,
      save_path: "out/lantern.gif",
    });
    assert.equal(gifRes.images.length, 1);
    assert.equal(gifRes.images[0]?.mime_type, "image/gif");
    assert.equal(gifRes.images[0]?.name, "generated-1.gif");
    assert.match(gifRes.images[0]?.uri ?? "", /\.gif$/);
    assert.equal(existsSync(resolve(root, "out/lantern.gif")), true);
    assert.deepEqual(genRequests[0], {
      model: "gpt-image-2.6-sunburst",
      prompt: "a monkey lifting a glowing lantern",
      n: 1,
      output_format: "gif",
      frame_count: 9,
      frame_duration_ms: 200,
    });

    // 2. Non-GPT image models keep response_format=b64_json and forward output_format
    await imageService.generate(worker.id, {
      prompt: "a minimalist logo",
      model: "seedream-4",
      output_format: "webp",
    });
    assert.equal(genRequests[1]?.response_format, "b64_json");
    assert.equal(genRequests[1]?.output_format, "webp");

    // 3. Edit mode with GIF output forwards multipart fields and omits response_format for GPT Image
    writeFileSync(resolve(root, "still.png"), SAMPLE_PNG);
    const editRes = await imageService.generate(worker.id, {
      prompt: "animate blinking lights",
      model: "gpt-image-2.6-sunburst",
      mode: "edit",
      input_images: ["still.png"],
      output_format: "gif",
      frame_count: 6,
      frame_duration_ms: 150,
    });
    assert.equal(editRes.images[0]?.mime_type, "image/gif");
    assert.equal(editRes.images[0]?.name, "generated-1.gif");
    assert.equal(editBodies.length, 1);
    assert.match(editBodies[0]!, /name="output_format"\r\n\r\ngif/);
    assert.match(editBodies[0]!, /name="frame_count"\r\n\r\n6/);
    assert.match(editBodies[0]!, /name="frame_duration_ms"\r\n\r\n150/);
    assert.equal(editBodies[0]!.includes('name="response_format"'), false);

    // 4. GIF errors surface directly without falling back to /chat/completions
    await assert.rejects(
      () => imageService.generate(worker.id, { prompt: "fail-gif", model: "gpt-image-2.6-sunburst", output_format: "gif" }),
      /GIF preview not enabled/,
    );
    assert.equal(chatHits, 0);

    // 5. Validation errors for invalid GIF/format parameters
    await assert.rejects(
      () => imageService.generate(worker.id, { prompt: "x", output_format: "png", frame_count: 8 }),
      /仅在 output_format 为 "gif" 时支持/,
    );
    await assert.rejects(
      () => imageService.generate(worker.id, { prompt: "x", frame_duration_ms: 200 }),
      /仅在 output_format 为 "gif" 时支持/,
    );
    await assert.rejects(
      () => imageService.generate(worker.id, { prompt: "x", output_format: "gif", frame_count: 20 }),
      /frame_count 必须为 2 到 16/,
    );
    await assert.rejects(
      () => imageService.generate(worker.id, { prompt: "x", output_format: "gif", frame_duration_ms: 10 }),
      /frame_duration_ms 必须为 20 到 2000/,
    );

    // 6. End-to-end MCP Gateway accepts GIF arguments and returns image/gif
    const mcpUrl = await gateway.start();
    orchestrator.setMcpUrl(mcpUrl, (token) => gateway.revoke(token));
    const issued = orchestrator.issueInteractiveMcp(worker.id)!;
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${issued.mcpToken}`,
    };
    const parseMcp = async (res: Response) => {
      const raw = await res.text();
      if (raw.includes("data: ")) {
        const line = raw.split("\n").find((l) => l.startsWith("data: "));
        return JSON.parse((line ?? "").slice(6)) as Record<string, unknown>;
      }
      return JSON.parse(raw) as Record<string, unknown>;
    };
    const initRes = await fetch(mcpUrl, {
      method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } }),
    });
    const sessionId = initRes.headers.get("mcp-session-id") ?? "";
    const sessionHeaders = { ...headers, ...(sessionId ? { "mcp-session-id": sessionId } : {}) };
    const callGen = await fetch(mcpUrl, {
      method: "POST", headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "generate_image",
          arguments: { prompt: "spinning planet", output_format: "gif", frame_count: 8, frame_duration_ms: 120 },
        },
      }),
    });
    const callGenBody = await parseMcp(callGen) as { result?: { content?: Array<{ text?: string }> } };
    const payload = JSON.parse(callGenBody.result?.content?.[0]?.text ?? "{}") as { images?: Array<{ mime_type: string; name?: string }> };
    assert.equal(payload.images?.[0]?.mime_type, "image/gif");
    assert.equal(payload.images?.[0]?.name, "generated-1.gif");
  } finally {
    await gateway.close();
    await mock.close();
    db.close();
  }
});
