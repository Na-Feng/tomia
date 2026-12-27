import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_IMAGE_BYTES } from "./artifacts.js";
import { MAX_PDF_ATTACHMENT_BYTES, storeUploadedAttachment } from "./attachments.js";
import { readWorkspaceImage } from "./workspace.js";
import { isWithinDirectory } from "./platform.js";
import { buildLanAllowedHostSet, isPrivateLanAddress, normalizeLanAddress, type LanAccessManager } from "./lan-access.js";
import { TOMIA_VERSION } from "./version.js";
import type { Database } from "./db.js";
import type { CommittedEventBus } from "./event-bus.js";
import { toRpcError } from "./rpc-schema.js";
import { createZipArchive } from "./diagnostics.js";
import type { Logger } from "./log.js";
import type { Orchestrator } from "./orchestrator.js";
import type { EventRecord } from "./types.js";
import type { TurnPhasePayload } from "./turn-status.js";
import type { LiveStreamSnapshot } from "./thread-session-ops.js";

export type RequestSource = "local" | "lan";

export interface RpcRequestContext {
  source: RequestSource;
  deviceId?: string;
}

export interface WebConsoleOptions {
  orchestrator: Orchestrator;
  db: Database;
  events: CommittedEventBus;
  log: Logger;
  handleRpc: (method: string, params: Record<string, unknown>, context?: RpcRequestContext) => Promise<unknown>;
  lanAccess?: LanAccessManager;
  resolveThreadCwd?: (threadId?: string) => string;
  getDiagnosticBundle?: () => Promise<{ filename: string; files: Array<{ name: string; content: string; truncated: boolean }> }>;
  readLogTail?: (fileName: string) => { name: string; content: string; truncated: boolean };
  getLiveSnapshots?: () => Record<string, LiveStreamSnapshot>;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const CSP_HEADER = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'";
const FALLBACK_CSP = "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'";

export class WebConsole {
  private server?: Server;
  private lanServer?: HttpsServer;
  private url?: string;
  private readonly token: string;
  private readonly host: string;
  private readonly allowedHosts: Set<string>;
  private readonly sseClients = new Map<ServerResponse, RpcRequestContext>();
  private readonly rpcCache = new Map<string, Promise<unknown>>();
  private readonly previews = new Map<string, { code: string; kind: "html" | "svg"; createdAt: number }>();
  private readonly uiRoot?: string;
  private port?: number;
  private unsubEvents?: () => void;
  private pingTimer?: NodeJS.Timeout;

  constructor(private readonly options: WebConsoleOptions) {
    const configuredToken = process.env.TOMIA_WEB_TOKEN;
    if (configuredToken !== undefined) {
      const token = configuredToken.trim();
      if (!/^[\x21-\x7e]{24,}$/.test(token)) throw new Error("TOMIA_WEB_TOKEN must be at least 24 visible non-whitespace characters");
      this.token = token;
    } else {
      this.token = randomBytes(24).toString("hex");
    }
    this.host = process.env.TOMIA_WEB_HOST?.trim() || "127.0.0.1";
    this.allowedHosts = new Set(["127.0.0.1", "localhost", "::1"]);
    addAllowedHost(this.allowedHosts, this.host);
    for (const host of (process.env.TOMIA_WEB_ALLOWED_HOSTS ?? "").split(",")) addAllowedHost(this.allowedHosts, host);
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [resolve(here, "ui"), resolve(here, "../dist/ui")];
    this.uiRoot = candidates.find((dir) => {
      const indexHtml = resolve(dir, "index.html");
      return existsSync(indexHtml) && !readFileSync(indexHtml, "utf8").includes(".tsx");
    });
  }

  async start(): Promise<string> {
    const port = Number(process.env.TOMIA_WEB_PORT ?? 0);
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((error) => {
        this.options.log.error("web.request.failed", { error: error instanceof Error ? error.message : String(error) });
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "Internal server error" }));
      });
    });
    await new Promise<void>((resolveListen, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(port, this.host, () => resolveListen());
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("Web console has no TCP address");
    this.port = address.port;
    const printableHost = this.host.includes(":") && !this.host.startsWith("[") ? `[${this.host}]` : this.host;
    this.url = `http://${printableHost}:${address.port}/?token=${this.token}`;
    this.unsubEvents = this.options.events.subscribe((event) => this.broadcastEvent(event));
    this.pingTimer = setInterval(() => {
      for (const client of this.sseClients.keys()) if (client.writable) client.write(`: ping ${Date.now()}\n\n`);
    }, 15_000);
    this.pingTimer.unref();
    this.options.log.info("web.started", { url: this.url.replace(this.token, "[REDACTED]") });
    return this.url;
  }

  async startLan(): Promise<{ port: number; host: string; fingerprint: string }> {
    const lan = this.options.lanAccess;
    if (!lan) throw new Error("LAN access manager is not configured");
    if (this.lanServer) await this.stopLan();
    const cfg = lan.getConfig();
    const identity = lan.ensureTlsIdentity();
    const server = createHttpsServer({ key: identity.keyPem, cert: identity.certPem }, (req, res) => {
      void this.handle(req, res, "lan").catch((error) => {
        this.options.log.error("web.lan.request.failed", { error: error instanceof Error ? error.message : String(error) });
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "Internal server error" }));
      });
    });
    try {
      await new Promise<void>((resolveListen, reject) => {
        server.once("error", reject);
        server.listen(cfg.port, cfg.bind_address, () => {
          server.removeListener("error", reject);
          resolveListen();
        });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lan.setRunningState(false, message);
      this.options.log.error("web.lan.start_failed", { host: cfg.bind_address, port: cfg.port, error: message });
      throw error;
    }
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("LAN HTTPS listener has no TCP address");
    }
    this.lanServer = server;
    lan.setRunningState(true);
    this.options.log.info("web.lan.started", { host: cfg.bind_address, port: address.port, fingerprint: identity.fingerprint.slice(0, 16) });
    return { port: address.port, host: cfg.bind_address, fingerprint: identity.fingerprint };
  }

  async stopLan(): Promise<void> {
    for (const [client, meta] of this.sseClients) {
      if (meta.source === "lan") {
        client.end();
        this.sseClients.delete(client);
      }
    }
    const server = this.lanServer;
    this.lanServer = undefined;
    if (server) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      this.options.log.info("web.lan.stopped");
    }
    this.options.lanAccess?.setRunningState(false);
  }

  disconnectLanDevice(deviceId: string): number {
    let closed = 0;
    for (const [client, meta] of this.sseClients) {
      if (meta.source === "lan" && meta.deviceId === deviceId) {
        client.end();
        this.sseClients.delete(client);
        closed += 1;
      }
    }
    return closed;
  }

  activeLanConnectionCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const meta of this.sseClients.values()) {
      if (meta.source === "lan" && meta.deviceId) {
        counts.set(meta.deviceId, (counts.get(meta.deviceId) ?? 0) + 1);
      }
    }
    return counts;
  }

  async close(): Promise<void> {
    await this.stopLan();
    this.unsubEvents?.();
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const client of this.sseClients.keys()) client.end();
    this.sseClients.clear();
    const server = this.server;
    if (server?.listening) await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  }

  emitDelta(payload: { thread_id: string; delta: string }): void {
    const frame = `event: delta\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.sseClients.keys()) {
      if (client.writable && client.writableLength < 512_000) client.write(frame);
    }
  }

  emitPhase(payload: TurnPhasePayload): void {
    const frame = `event: phase\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.sseClients.keys()) {
      if (client.writable) client.write(frame);
    }
  }

  emitSuggestion(payload: { thread_id: string; suggestion: string | null }): void {
    const frame = `event: suggestion\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.sseClients.keys()) {
      if (client.writable) client.write(frame);
    }
  }

  emitThinking(payload: { thread_id: string; delta: string; started_at: number }): void {
    const frame = `event: thinking\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.sseClients.keys()) {
      if (client.writable && client.writableLength < 512_000) client.write(frame);
    }
  }

  emitToolOutput(payload: { thread_id: string; item_key: string; delta: string }): void {
    const frame = `event: tool_output\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.sseClients.keys()) {
      if (client.writable && client.writableLength < 512_000) client.write(frame);
    }
  }

  emitWorkspaceChanged(threadId: string): void {
    const frame = `event: workspace\ndata: ${JSON.stringify({ thread_id: threadId })}\n\n`;
    for (const client of this.sseClients.keys()) {
      if (client.writable) client.write(frame);
    }
  }

  get address(): string | undefined {
    return this.url;
  }

  private broadcastEvent(event: EventRecord): void {
    const frame = `id: ${event.seq}\nevent: state\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of this.sseClients.keys()) {
      if (client.writable) client.write(frame);
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse, source: RequestSource = "local"): Promise<void> {
    if (source === "lan") {
      if (!isPrivateLanAddress(req.socket.remoteAddress)) {
        this.options.log.info("web.lan.blocked_ip", { ip: normalizeLanAddress(req.socket.remoteAddress) });
        res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "Forbidden source address" }));
        return;
      }
      const cfg = this.options.lanAccess?.getConfig();
      const lanHosts = buildLanAllowedHostSet(cfg?.bind_address ? [cfg.bind_address] : []);
      if (!validHost(req.headers.host, lanHosts)) {
        res.writeHead(403, { "content-type": "text/plain" }).end("Forbidden host");
        return;
      }
    } else if (!validHost(req.headers.host, this.allowedHosts)) {
      res.writeHead(403, { "content-type": "text/plain" }).end("Forbidden host");
      return;
    }
    const url = new URL(req.url ?? "/", source === "lan" ? "https://127.0.0.1" : "http://127.0.0.1");
    if (source === "lan" && url.pathname === "/api/lan/info" && req.method === "GET") {
      const lan = this.options.lanAccess;
      if (!lan) { res.writeHead(404).end(); return; }
      const cfg = lan.getConfig();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({
        host_id: cfg.host_id,
        display_name: cfg.display_name,
        version: TOMIA_VERSION,
        pairing_active: lan.isPairingActive(),
      }));
      return;
    }
    if (source === "lan" && url.pathname === "/api/lan/pair" && req.method === "POST") {
      await this.handleLanPair(req, res);
      return;
    }
    if (url.pathname === "/api/auth" && req.method === "POST") {
      const body = await readJsonBody(req);
      const token = typeof body.token === "string" ? body.token : "";
      if (!token) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Invalid token" }));
        return;
      }
      const ok = source === "lan"
        ? Boolean(this.options.lanAccess?.authenticateDeviceToken(token, req.socket.remoteAddress))
        : this.tokenMatches(token);
      if (!ok) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Invalid token" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "set-cookie": this.sessionCookie(req, token, source) }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (!url.pathname.startsWith("/api/") && req.method === "GET") {
      this.serveStatic(url, res, req, source);
      return;
    }
    const previewMatch = url.pathname.match(/^\/api\/preview\/([a-f0-9]{48})$/);
    if (previewMatch && req.method === "GET") {
      this.servePreview(previewMatch[1]!, res);
      return;
    }
    const auth = this.authorize(req, source);
    if (!auth.ok) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if (req.method === "POST" && auth.via === "cookie" && req.headers["x-tomia-client"] !== "web") {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "Missing client header" }));
      return;
    }
    if (url.pathname === "/api/preview" && req.method === "POST") {
      await this.handlePreviewCreate(req, res);
      return;
    }
    if (url.pathname === "/api/workspace/image" && req.method === "GET") {
      this.handleWorkspaceImage(url, res);
      return;
    }
    if (url.pathname === "/api/status" && req.method === "GET") {
      const runs = this.options.orchestrator.runs();
      const run = url.searchParams.get("run_id") ? this.options.orchestrator.run(url.searchParams.get("run_id") ?? "") : runs.at(-1);
      const data = run ? { run, tasks: this.options.orchestrator.tasks(run.id), workers: this.options.orchestrator.workers(run.id) } : { run: null, tasks: [], workers: [] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...data, approvals: this.options.orchestrator.pendingApprovals() }));
      return;
    }
    if (url.pathname === "/api/rpc" && req.method === "POST") {
      await this.handleRpc(req, res, { source, ...(auth.deviceId ? { deviceId: auth.deviceId } : {}) });
      return;
    }
    if (url.pathname === "/api/upload" && req.method === "POST") {
      await this.handleUpload(req, url, res);
      return;
    }
    if (url.pathname === "/api/upload/file" && req.method === "POST") {
      await this.handleFileUpload(req, res);
      return;
    }
    if (url.pathname === "/api/artifact/raw" && req.method === "GET") {
      this.handleArtifactRaw(url, res);
      return;
    }
    if (url.pathname === "/api/diagnostics/bundle" && req.method === "GET") {
      await this.handleDiagnosticBundle(res);
      return;
    }
    if (url.pathname === "/api/diagnostics/log" && req.method === "GET") {
      this.handleDiagnosticLogDownload(url, res);
      return;
    }
    if (url.pathname === "/api/events" && req.method === "GET") {
      this.handleSse(req, url, res, { source, ...(auth.deviceId ? { deviceId: auth.deviceId } : {}) });
      return;
    }
    res.writeHead(404).end();
  }

  private async handleLanPair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const lan = this.options.lanAccess;
    if (!lan) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "LAN pairing unavailable" }));
      return;
    }
    let body: Record<string, unknown>;
    try { body = await readJsonBody(req); } catch (error) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      return;
    }
    const code = typeof body.code === "string" ? body.code : "";
    const deviceName = typeof body.device_name === "string" ? body.device_name : "";
    try {
      const result = lan.pairWithCode(code, deviceName, req.socket.remoteAddress);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(result));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ error: message }));
    }
  }

  private servePreview(id: string, res: ServerResponse): void {
    const entry = this.previews.get(id);
    if (!entry || Date.now() - entry.createdAt > 10 * 60_000) {
      this.previews.delete(id);
      res.writeHead(404).end("Preview not found");
      return;
    }
    const csp = entry.kind === "svg"
      ? "default-src 'none'; script-src 'none'; object-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
      : "default-src 'none'; script-src 'none'; object-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "content-security-policy": csp,
    }).end(entry.code);
  }

  private async handlePreviewCreate(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, unknown>;
    try { body = await readJsonBody(req); } catch (error) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      return;
    }
    const kind = body.kind === "svg" ? "svg" : body.kind === "html" ? "html" : undefined;
    const code = typeof body.code === "string" ? body.code : "";
    if (!kind || typeof body.code !== "string" || code.length > 512_000) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "code and kind required; code must be <= 512000 chars" }));
      return;
    }
    for (const [key, entry] of this.previews) if (Date.now() - entry.createdAt > 10 * 60_000) this.previews.delete(key);
    if (this.previews.size >= 32) {
      const oldest = this.previews.keys().next().value;
      if (oldest) this.previews.delete(oldest);
    }
    const id = randomBytes(24).toString("hex");
    const html = kind === "svg" ? svgPreviewPage(code) : code;
    this.previews.set(id, { code: html, kind, createdAt: Date.now() });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, url: `/api/preview/${id}` }));
  }

  private handleWorkspaceImage(url: URL, res: ServerResponse): void {
    const path = url.searchParams.get("path") ?? "";
    const threadId = url.searchParams.get("thread_id") ?? undefined;
    if (!path) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "path required" }));
      return;
    }
    try {
      const cwd = this.options.resolveThreadCwd?.(threadId);
      if (!cwd) throw new Error("工作区不可用");
      const image = readWorkspaceImage(cwd, path);
      res.writeHead(200, {
        "content-type": image.mime,
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
        "cache-control": "no-cache",
        "content-length": String(image.bytes.length),
      }).end(image.bytes);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const missing = message.includes("不存在") || message.includes("不可用");
      res.writeHead(missing ? 404 : 400, { "content-type": "application/json" }).end(JSON.stringify({ error: message }));
    }
  }

  private async handleDiagnosticBundle(res: ServerResponse): Promise<void> {
    if (!this.options.getDiagnosticBundle) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Diagnostics bundle unavailable" }));
      return;
    }
    try {
      const bundle = await this.options.getDiagnosticBundle();
      const zip = createZipArchive(bundle.files.map((item) => ({ name: item.name, content: item.content })));
      const safeName = bundle.filename.replace(/[^A-Za-z0-9._-]/g, "_");
      res.writeHead(200, {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${safeName}"`,
        "content-length": String(zip.length),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      }).end(zip);
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  }

  private handleDiagnosticLogDownload(url: URL, res: ServerResponse): void {
    if (!this.options.readLogTail) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Diagnostics logs unavailable" }));
      return;
    }
    const file = url.searchParams.get("file") ?? "tomia.jsonl";
    try {
      const tail = this.options.readLogTail(file);
      const body = Buffer.from(tail.content, "utf8");
      const downloadName = (tail.truncated ? tail.name.replace(/(\.[^.]+)$/, ".tail$1") : tail.name).replace(/[^A-Za-z0-9._-]/g, "_");
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="${downloadName}"`,
        "content-length": String(body.length),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-tomia-truncated": tail.truncated ? "1" : "0",
      }).end(body);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.writeHead(message.includes("not found") ? 404 : 400, { "content-type": "application/json" }).end(JSON.stringify({ error: message }));
    }
  }

  private async handleRpc(req: IncomingMessage, res: ServerResponse, context: RpcRequestContext): Promise<void> {
    let body: Record<string, unknown>;
    try { body = await readJsonBody(req); } catch (error) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: String(error) } }));
      return;
    }
    const id = body.id ?? null;
    const method = typeof body.method === "string" ? body.method : "";
    const params = (typeof body.params === "object" && body.params !== null ? body.params : {}) as Record<string, unknown>;
    if (!method) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32600, message: "Missing RPC method" } }));
      return;
    }
    const cacheKey = typeof id === "string" && id.startsWith("idem:") ? `${context.source}:${context.deviceId ?? "local"}:${method}:${id}` : undefined;
    try {
      let pending = cacheKey ? this.rpcCache.get(cacheKey) : undefined;
      if (!pending) {
        pending = this.options.handleRpc(method, params, context);
        if (cacheKey) {
          this.rpcCache.set(cacheKey, pending);
          if (this.rpcCache.size > 1000) {
            const first = this.rpcCache.keys().next().value;
            if (first) this.rpcCache.delete(first);
          }
        }
      }
      const result = await pending;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    } catch (error) {
      if (cacheKey) this.rpcCache.delete(cacheKey);
      const payload = toRpcError(error);
      this.options.log.error("web.rpc.error", { method, source: context.source, code: payload.code, error: payload.message });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, error: payload }));
    }
  }

  private async handleUpload(req: IncomingMessage, url: URL, res: ServerResponse): Promise<void> {
    let bytes: Buffer;
    try { bytes = await readBinaryBody(req, MAX_IMAGE_BYTES); } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      res.writeHead(msg.includes("too large") ? 413 : 400, { "content-type": "application/json" }).end(JSON.stringify({ error: msg }));
      return;
    }
    try {
      const name = url.searchParams.get("name")?.slice(0, 120) || undefined;
      const attachment = this.options.orchestrator.artifacts.putImage(bytes, "web", name);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(attachment));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  }

  private async handleFileUpload(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bytes: Buffer;
    try { bytes = await readBinaryBody(req, MAX_PDF_ATTACHMENT_BYTES); } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      res.writeHead(msg.includes("too large") ? 413 : 400, { "content-type": "application/json" }).end(JSON.stringify({ error: msg }));
      return;
    }
    try {
      let name = "attachment";
      try { name = decodeURIComponent(String(req.headers["x-filename"] ?? "")).slice(0, 160) || "attachment"; } catch { name = String(req.headers["x-filename"] ?? "attachment").slice(0, 160); }
      const attachment = storeUploadedAttachment(bytes, { name, mimeType: String(req.headers["content-type"] ?? ""), artifacts: this.options.orchestrator.artifacts, producer: "web" });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(attachment));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  }

  private handleArtifactRaw(url: URL, res: ServerResponse): void {
    const uri = url.searchParams.get("uri") ?? "";
    if (!uri) { res.writeHead(400).end("uri required"); return; }
    try {
      const { bytes, artifact } = this.options.orchestrator.artifacts.readBinary(uri);
      res.writeHead(200, {
        "content-type": artifact.type.startsWith("image/") ? artifact.type : "application/octet-stream",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
        "cache-control": "private, max-age=31536000, immutable",
        "content-length": String(bytes.length),
      }).end(bytes);
    } catch {
      res.writeHead(404).end("Artifact not found");
    }
  }

  private handleSse(req: IncomingMessage, url: URL, res: ServerResponse, context: RpcRequestContext): void {
    const rawSince = url.searchParams.get("since_seq") ?? String(req.headers["last-event-id"] ?? "");
    const since = rawSince ? Number(rawSince) : this.options.db.latestSeq();
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const latest = this.options.db.latestSeq();
    if (Number.isFinite(since) && latest - since > 2000) {
      res.write(`event: resync\ndata: ${JSON.stringify({ latest_seq: latest })}\n\n`);
    } else if (Number.isFinite(since) && since < latest) {
      for (const event of this.options.db.events(since, 2000)) {
        res.write(`id: ${event.seq}\nevent: state\ndata: ${JSON.stringify(event)}\n\n`);
      }
    }
    res.write(`event: ready\ndata: ${JSON.stringify({ latest_seq: this.options.db.latestSeq() })}\n\n`);
    const snapshots = this.options.getLiveSnapshots?.();
    if (snapshots && Object.keys(snapshots).length > 0) {
      res.write(`event: live_snapshot\ndata: ${JSON.stringify(snapshots)}\n\n`);
    }
    this.sseClients.set(res, context);
    req.on("close", () => { this.sseClients.delete(res); });
  }

  private serveStatic(url: URL, res: ServerResponse, req: IncomingMessage, source: RequestSource): void {
    const queryToken = url.searchParams.get("token");
    const extraHeaders: Record<string, string> = source === "local" && queryToken && this.tokenMatches(queryToken) && this.queryTokenAllowed(req)
      ? { "set-cookie": this.sessionCookie(req, this.token, "local") }
      : {};
    if (!this.uiRoot) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": FALLBACK_CSP, ...extraHeaders }).end(fallbackPage());
      return;
    }
    const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const candidate = resolve(this.uiRoot, rel);
    const inRoot = isWithinDirectory(this.uiRoot, candidate);
    const target = inRoot && existsSync(candidate) && statSync(candidate).isFile() ? candidate : resolve(this.uiRoot, "index.html");
    const mime = MIME_TYPES[extname(target)] ?? "application/octet-stream";
    const headers: Record<string, string> = { "content-type": mime, "x-content-type-options": "nosniff", ...extraHeaders };
    if (target.endsWith(".html")) { headers["content-security-policy"] = CSP_HEADER; headers["cache-control"] = "no-cache"; }
    else headers["cache-control"] = "public, max-age=31536000, immutable";
    res.writeHead(200, headers).end(readFileSync(target));
  }

  private authorize(req: IncomingMessage, source: RequestSource): { ok: boolean; via?: "header" | "cookie"; deviceId?: string } {
    const header = req.headers["x-tomia-token"];
    const cookie = parseCookie(req.headers.cookie, "tomia_token");
    if (source === "lan") {
      const lan = this.options.lanAccess;
      if (!lan) return { ok: false };
      if (typeof header === "string") {
        const device = lan.authenticateDeviceToken(header, req.socket.remoteAddress);
        if (device) return { ok: true, via: "header", deviceId: device.id };
      }
      if (cookie) {
        const device = lan.authenticateDeviceToken(cookie, req.socket.remoteAddress);
        if (device) return { ok: true, via: "cookie", deviceId: device.id };
      }
      return { ok: false };
    }
    if (typeof header === "string" && this.tokenMatches(header)) return { ok: true, via: "header" };
    if (cookie && this.tokenMatches(cookie)) return { ok: true, via: "cookie" };
    return { ok: false };
  }

  private queryTokenAllowed(req: IncomingMessage): boolean {
    const override = process.env.TOMIA_WEB_ALLOW_QUERY_TOKEN?.trim().toLowerCase();
    if (override) return override === "1" || override === "true" || override === "yes";
    const host = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
    const secure = req.headers["x-forwarded-proto"] === "https" || Boolean((req.socket as { encrypted?: boolean }).encrypted);
    if (secure) return false;
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  }

  private tokenMatches(provided: string): boolean {
    const left = Buffer.from(provided);
    const right = Buffer.from(this.token);
    return left.length === right.length && timingSafeEqual(left, right);
  }

  connectionInfo(): { url: string; port: number; host: string; token: string } {
    if (!this.url || this.port === undefined) throw new Error("Web console is not started");
    return { url: this.url, port: this.port, host: this.host, token: this.token };
  }

  private sessionCookie(req: IncomingMessage, token: string, source: RequestSource): string {
    const secure = source === "lan" || req.headers["x-forwarded-proto"] === "https" || Boolean((req.socket as { encrypted?: boolean }).encrypted);
    const ttl = Number(process.env.TOMIA_WEB_SESSION_TTL_SECONDS ?? "43200");
    const maxAge = Number.isFinite(ttl) && ttl > 0 ? `; Max-Age=${Math.floor(ttl)}` : "";
    return `tomia_token=${token}; HttpOnly; SameSite=Strict; Path=/${maxAge}${secure ? "; Secure" : ""}`;
  }
}

function validHost(host: string | undefined, allowedHosts: Set<string>): boolean {
  const parts = parseHost(host);
  if (!parts) return false;
  return allowedHosts.has(parts.name) || Boolean(parts.port && allowedHosts.has(`${parts.name}|${parts.port}`));
}

function addAllowedHost(allowedHosts: Set<string>, host: string | undefined): void {
  const parts = parseHost(host);
  if (!parts) return;
  allowedHosts.add(parts.port ? `${parts.name}|${parts.port}` : parts.name);
}

function parseHost(host: string | undefined): { name: string; port?: string } | undefined {
  const value = host?.trim().toLowerCase() ?? "";
  if (!value) return undefined;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end <= 0) return { name: value };
    const name = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (!rest) return { name };
    if (/^:\d+$/.test(rest)) return { name, port: rest.slice(1) };
    return undefined;
  }
  const firstColon = value.indexOf(":");
  const lastColon = value.lastIndexOf(":");
  if (firstColon >= 0 && firstColon === lastColon) {
    const [name, port] = value.split(":", 2);
    if (name && port && /^\d+$/.test(port)) return { name, port };
  }
  return { name: value };
}

function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk.toString();
    if (raw.length > 4_000_000) throw new Error("Request body too large");
  }
  return raw ? JSON.parse(raw) as Record<string, unknown> : {};
}

async function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error(`Payload too large (max ${maxBytes} bytes)`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function svgPreviewPage(svg: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;min-height:100%;display:grid;place-items:center;background:transparent}svg{max-width:100vw;max-height:100vh}</style></head><body>${svg}</body></html>`;
}

function fallbackPage(): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Tomia Workbench</title></head><body><h1>Tomia Workbench</h1><p>UI bundle not built yet. Run <code>npm run build</code>.</p></body></html>`;
}
