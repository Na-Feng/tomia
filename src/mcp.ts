import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Orchestrator } from "./orchestrator.js";
import type { Logger } from "./log.js";
import type { FusionDelegationInput, FusionDelegationResult, TurnReport } from "./types.js";
import { fusionDelegationInputSchema } from "./fusion-config.js";
import type { ImageToolService } from "./image-service.js";
import { TOMIA_VERSION } from "./version.js";

const reportSchema = z.object({
  status: z.enum(["done", "blocked", "needs_input"]),
  summary: z.string(),
  artifacts: z.array(z.string()).optional(),
  question: z.string().optional(),
});

export class McpGateway {
  private server?: Server;
  private port?: number;
  private readonly transports = new Map<string, StreamableHTTPServerTransport>();

  constructor(
    private readonly orchestrator: Orchestrator,
    private readonly log: Logger,
    private readonly options: {
      imageService?: ImageToolService;
      isReady?: () => boolean;
      runSidekick?: (workerId: string, input: FusionDelegationInput, hooks?: { onProgress?: (message: string) => void }) => Promise<FusionDelegationResult>;
    } = {},
  ) {}

  async start(): Promise<string> {
    if (this.server) return this.url();
    this.server = createServer((req, res) => { void this.handle(req, res).catch((error) => {
      this.log.error("mcp.request.failed", { error: error instanceof Error ? error.message : String(error) });
      if (!res.headersSent) res.writeHead(500).end(JSON.stringify({ error: "Internal server error" }));
    }); });
    this.server.requestTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(0, "127.0.0.1", () => resolve());
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("MCP server has no TCP address");
    this.port = address.port;
    this.log.info("mcp.started", { port: this.port });
    return this.url();
  }

  url(): string {
    if (!this.port) throw new Error("MCP server not started");
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  async revoke(token: string): Promise<void> {
    const transport = this.transports.get(token);
    if (!transport) return;
    this.transports.delete(token);
    await transport.close();
  }

  async close(): Promise<void> {
    for (const transport of this.transports.values()) await transport.close();
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => this.server?.close((error) => error ? reject(error) : resolve()));
    this.server = undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url !== "/mcp") { res.writeHead(404).end(); return; }
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    const identity = token ? this.orchestrator.authenticate(token) : undefined;
    if (!token || !identity) { res.writeHead(401).end(JSON.stringify({ error: "Invalid session token" })); return; }
    if (this.options.isReady && !this.options.isReady()) { res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "Runtime is not ready" })); return; }
    const body = await readJson(req);
    let transport = this.transports.get(token);
    if (transport && isInitialize(body)) {
      this.transports.delete(token);
      await transport.close();
      transport = undefined;
    }
    if (!transport) {
      transport = await this.createTransport(identity.role, identity.workerId, token);
      this.transports.set(token, transport);
    }
    (req as IncomingMessage & { body: unknown }).body = body;
    await transport.handleRequest(req, res, body);
    if (req.method === "DELETE") {
      this.transports.delete(token);
      await transport.close();
    }
  }

  private async createTransport(role: string, workerId: string, token: string): Promise<StreamableHTTPServerTransport> {
    const server = new McpServer({ name: "tomia", version: TOMIA_VERSION });
    if (role === "lead") this.registerAdminTools(server);
    else if (role.startsWith("collab:")) this.registerCollabTools(server);
    else if (role === "interactive" || role === "fusion:lead" || role === "assistant") {
      this.registerInteractiveTools(server, workerId);
      if (role === "fusion:lead") this.registerFusionLeadTools(server, workerId);
    } else {
      this.registerWorkerTools(server, workerId, token);
      this.registerGenerateImageTool(server, workerId);
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
    await server.connect(transport);
    return transport;
  }

  private registerCollabTools(server: McpServer): void {
    server.registerTool("artifact_get", {
      description: "Read an artifact by URI",
      inputSchema: z.object({ uri: z.string(), offset: z.number().optional(), limit: z.number().optional(), grep: z.string().optional() }),
    }, async (args) => text(this.orchestrator.readArtifact(args.uri, args)));
  }

  private registerInteractiveTools(server: McpServer, workerId: string): void {
    this.registerGenerateImageTool(server, workerId);
    server.registerTool("artifact_get", {
      description: "Read an artifact by URI",
      inputSchema: z.object({ uri: z.string(), offset: z.number().optional(), limit: z.number().optional(), grep: z.string().optional() }),
    }, async (args) => text(this.orchestrator.readArtifact(args.uri, args)));
  }

  private registerFusionLeadTools(server: McpServer, workerId: string): void {
    server.registerTool("sidekick_run", {
      description: "Delegate execution, multi-file edits, exploration, or verification to the persistent Sidekick agent, or to a user-configured assistant when `assistant_id` is set, and receive a concise structured report with exact workspace diff summary.",
      inputSchema: fusionDelegationInputSchema,
    }, async (args, extra) => {
      if (!this.options.runSidekick) throw new Error("Fusion sidekick runner is unavailable");
      const progressToken = extra._meta?.progressToken;
      let step = 0;
      const result = await this.options.runSidekick(workerId, args as FusionDelegationInput, {
        ...(progressToken !== undefined ? {
          onProgress: (message: string) => {
            step += 1;
            void extra.sendNotification({
              method: "notifications/progress",
              params: { progressToken, progress: step, message },
            }).catch(() => undefined);
          },
        } : {}),
      });
      return text(JSON.stringify(result, null, 2));
    });
  }

  private registerGenerateImageTool(server: McpServer, workerId: string): void {
    server.registerTool("list_image_models", {
      description: "List available image generation and image editing models across configured custom providers and Magpie, including the active default image model. Call before generate_image when the user asks what image models exist or wants a specific model/provider.",
      inputSchema: z.object({}),
    }, async () => {
      if (!this.options.imageService) throw new Error("生图服务不可用");
      const catalog = await this.options.imageService.listModels();
      return text(JSON.stringify(catalog, null, 2));
    });
    server.registerTool("generate_image", {
      description: "Generate a new image or edit/restyle existing images using Tomia's configured image models (custom providers or Magpie). Invoke whenever the user asks to create, draw, design, illustrate, animate a GIF, or edit an image (poster, avatar, icon, wallpaper, illustration, product shot, animated GIF, background swap, style transfer). For image editing, pass mode='edit' and/or input_images (artifact://image/... URIs, workspace-relative image paths, or 'latest' to edit the user's attached/most recent image). Use output_format ('png', 'jpeg', 'webp', or 'gif') to request a specific format; animated GIF output supports optional frame_count (2-16) and frame_duration_ms (20-2000) on compatible models such as GPT Image. Generated images are automatically stored and rendered in chat.",
      inputSchema: z.object({
        prompt: z.string().min(1).describe("Detailed image generation or editing prompt"),
        model: z.string().optional().describe("Optional image model ID; omit to use the default configured image model"),
        provider_id: z.string().optional().describe("Optional provider ID from list_image_models (e.g. 'magpie' or custom provider id)"),
        size: z.string().optional().describe("Optional pixel size such as '1024x1024', '1536x1024', '1024x1536', or 'auto'"),
        aspect_ratio: z.string().optional().describe("Optional aspect ratio such as '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'"),
        mode: z.enum(["generate", "edit"]).optional().describe("Set 'edit' when modifying/restyling an existing image"),
        input_images: z.array(z.string()).max(4).optional().describe("Reference images for editing: artifact://image/... URIs, workspace image paths, or 'latest'"),
        output_format: z.enum(["png", "jpeg", "webp", "gif"]).optional().describe("Optional output image format ('png', 'jpeg', 'webp', or 'gif' for animated GIF on supported models)"),
        frame_count: z.number().int().min(2).max(16).optional().describe("Number of animation frames (2-16, default 9); only valid when output_format='gif'"),
        frame_duration_ms: z.number().int().min(20).max(2000).optional().describe("Delay per GIF frame in milliseconds (20-2000, default 200); only valid when output_format='gif'"),
        save_path: z.string().optional().describe("Optional workspace-relative path to also save the generated image file (write mode only)"),
      }),
    }, async (args) => {
      if (!this.options.imageService) throw new Error("生图服务不可用");
      const result = await this.options.imageService.generate(workerId, args);
      return text(JSON.stringify(result, null, 2));
    });
  }

  private registerWorkerTools(server: McpServer, workerId: string, token: string): void {
    server.registerTool("report", { description: "Report the turn outcome to Tomia", inputSchema: reportSchema }, async (args) => {
      this.orchestrator.report(workerId, args as TurnReport);
      return text("Report received");
    });
    server.registerTool("artifact_get", {
      description: "Read an artifact by URI",
      inputSchema: z.object({ uri: z.string(), offset: z.number().optional(), limit: z.number().optional(), grep: z.string().optional() }),
    }, async (args) => {
      const artifact = this.orchestrator.artifact(args.uri);
      if (!artifact) throw new Error(`Artifact not found: ${args.uri}`);
      const worker = this.orchestrator.getWorker(workerId);
      if (worker?.task_id && artifact.task_id && artifact.task_id !== worker.task_id) throw new Error("Artifact belongs to another task");
      return text(this.orchestrator.readArtifact(args.uri, args));
    });
    server.registerTool("note_add", { description: "Add a project note", inputSchema: z.object({ body: z.string() }) }, async (args) => {
      const worker = this.orchestrator.getWorker(workerId);
      if (!worker?.task_id) throw new Error("Worker has no task");
      this.orchestrator.addNote(worker.task_id, args.body);
      return text("Note recorded");
    });
    void token;
  }

  private registerAdminTools(server: McpServer): void {
    server.registerTool("run_status", { inputSchema: z.object({ run_id: z.string() }) }, async (args) => {
      const run = this.orchestrator.run(args.run_id);
      if (!run) throw new Error(`Run not found: ${args.run_id}`);
      return text(JSON.stringify({ run, tasks: this.orchestrator.tasks(run.id), workers: this.orchestrator.workers(run.id) }, null, 2));
    });
    server.registerTool("task_list", { inputSchema: z.object({ run_id: z.string().optional() }) }, async (args) => text(JSON.stringify(this.orchestrator.tasks(args.run_id), null, 2)));
    server.registerTool("worker_list", { inputSchema: z.object({ run_id: z.string().optional() }) }, async (args) => text(JSON.stringify(this.orchestrator.workers(args.run_id), null, 2)));
    server.registerTool("worker_spawn", { inputSchema: z.object({ task_id: z.string(), role: z.string() }) }, async (args) => {
      const worker = await this.orchestrator.spawnWorker(args.task_id, args.role);
      return text(JSON.stringify(worker, null, 2));
    });
    server.registerTool("worker_dispatch", {
      inputSchema: z.object({ worker_id: z.string(), message: z.string(), delivery: z.enum(["queue", "steer", "interrupt"]).optional() }),
    }, async (args) => {
      const id = this.orchestrator.workerSend(args.worker_id, args.message, args.delivery ?? "queue", "lead");
      return text(`Queued ${id}`);
    });
    server.registerTool("worker_steer", { inputSchema: z.object({ worker_id: z.string(), message: z.string() }) }, async (args) => {
      return text(`Queued ${this.orchestrator.workerSend(args.worker_id, args.message, "steer", "lead")}`);
    });
    server.registerTool("worker_interrupt", { inputSchema: z.object({ worker_id: z.string() }) }, async (args) => {
      await this.orchestrator.workerInterrupt(args.worker_id);
      return text("Interrupted");
    });
    server.registerTool("worker_archive", { inputSchema: z.object({ worker_id: z.string() }) }, async (args) => {
      await this.orchestrator.archiveWorker(args.worker_id);
      return text("Archived");
    });
    server.registerTool("queue_list", { inputSchema: z.object({ worker_id: z.string() }) }, async (args) => text(JSON.stringify(this.orchestrator.queue.list(args.worker_id), null, 2)));
    server.registerTool("queue_update", { inputSchema: z.object({ message_id: z.string(), version: z.number(), body: z.string() }) }, async (args) => {
      this.orchestrator.queue.update(args.message_id, args.version, args.body);
      return text("Updated");
    });
    server.registerTool("queue_cancel", { inputSchema: z.object({ message_id: z.string() }) }, async (args) => {
      this.orchestrator.queue.cancel(args.message_id);
      return text("Cancelled");
    });
    server.registerTool("queue_merge", { inputSchema: z.object({ worker_id: z.string(), message_ids: z.array(z.string()).min(2) }) }, async (args) => {
      const merged = this.orchestrator.queue.merge(args.worker_id, args.message_ids);
      return text(JSON.stringify(merged, null, 2));
    });
    server.registerTool("queue_move", { inputSchema: z.object({ message_id: z.string(), position: z.number().int().nonnegative() }) }, async (args) => {
      this.orchestrator.queue.move(args.message_id, args.position);
      return text("Moved");
    });
    server.registerTool("approval_list", {}, async () => text(JSON.stringify(this.orchestrator.pendingApprovals(), null, 2)));
    server.registerTool("approval_decide", { inputSchema: z.object({ approval_id: z.string(), approved: z.boolean(), value: z.unknown().optional() }) }, async (args) => {
      const approval = this.orchestrator.pendingApprovals().find((item) => item.id === args.approval_id);
      if (!approval) throw new Error(`Pending approval not found: ${args.approval_id}`);
      if (!this.orchestrator.canLeadDecide(args.approval_id)) throw new Error("This approval requires a human decision");
      await this.orchestrator.decideApproval(args.approval_id, args.approved, "lead", args.value);
      return text("Decision recorded");
    });
    server.registerTool("artifact_get", {
      inputSchema: z.object({ uri: z.string(), offset: z.number().optional(), limit: z.number().optional(), grep: z.string().optional() }),
    }, async (args) => text(this.orchestrator.readArtifact(args.uri, args)));
    server.registerTool("task_retry", { inputSchema: z.object({ task_id: z.string() }) }, async (args) => {
      this.orchestrator.retryTask(args.task_id);
      return text("Retried");
    });
    server.registerTool("task_skip", { inputSchema: z.object({ task_id: z.string() }) }, async (args) => {
      this.orchestrator.skipTask(args.task_id);
      return text("Skipped");
    });
  }
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

function isInitialize(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { method?: unknown }).method === "initialize";
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk.toString();
    if (raw.length > 2_000_000) throw new Error("MCP request exceeds 2MB");
  }
  if (!raw) return undefined;
  return JSON.parse(raw) as unknown;
}
