import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { connect as tlsConnect } from "node:tls";
import type { LanConnectionProfile, LanRouteEndpoint } from "./types.js";

export interface ParsedLanPairUri {
  host: string;
  port: number;
  code: string;
  certFingerprint: string;
  name: string;
  tailscaleHost?: string;
}

export interface LanPairResponse {
  host_id: string;
  display_name: string;
  device_id: string;
  device_token: string;
  cert_fingerprint: string;
  routes: Array<{ kind: "lan" | "tailscale"; host: string; port: number }>;
}

export interface ResolvedLanConnection {
  origin: string;
  url: string;
  route: LanRouteEndpoint;
  latencyMs: number;
  updatedRoutes: LanRouteEndpoint[];
}

export function normalizeFingerprint(raw: string): string {
  return raw.replace(/:/g, "").trim().toLowerCase();
}

export function isValidFingerprint(raw: string): boolean {
  return /^[a-f0-9]{64}$/.test(normalizeFingerprint(raw));
}

export function fingerprintsMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(normalizeFingerprint(actual), "utf8");
  const b = Buffer.from(normalizeFingerprint(expected), "utf8");
  return a.length === 64 && b.length === 64 && timingSafeEqual(a, b);
}

export function sha256Hex(raw: Buffer | string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function parseLanPairUri(raw: string): ParsedLanPairUri {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("tomia-lan://")) throw new Error("配对串必须以 tomia-lan:// 开头");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("配对串格式无效");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").trim();
  const port = Number(url.port || 19480);
  const code = (url.searchParams.get("code") ?? "").replace(/[\s-]/g, "");
  const certFingerprint = normalizeFingerprint(url.searchParams.get("fp") ?? "");
  const name = (url.searchParams.get("name") ?? host).trim().slice(0, 64) || host;
  const tailscaleHost = url.searchParams.get("ts")?.trim() || undefined;
  if (!host) throw new Error("配对串缺少主机地址");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("配对串端口无效");
  if (!/^\d{6}$/.test(code)) throw new Error("配对串缺少有效的 6 位配对码");
  if (!isValidFingerprint(certFingerprint)) throw new Error("配对串缺少有效的 SHA-256 证书指纹");
  return { host, port, code, certFingerprint, name, ...(tailscaleHost ? { tailscaleHost } : {}) };
}

export function formatOrigin(host: string, port: number): string {
  const printable = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `https://${printable}:${port}`;
}

export function pinnedJsonRequest<T>(options: {
  host: string;
  port: number;
  path: string;
  method?: "GET" | "POST";
  body?: unknown;
  headers?: Record<string, string>;
  expectedFingerprint: string;
  timeoutMs?: number;
}): Promise<{ status: number; data: T }> {
  const expected = normalizeFingerprint(options.expectedFingerprint);
  if (!isValidFingerprint(expected)) return Promise.reject(new Error("无效的 TLS 证书指纹"));
  const timeoutMs = options.timeoutMs ?? 6000;
  const payload = options.body !== undefined ? Buffer.from(JSON.stringify(options.body), "utf8") : undefined;
  return new Promise((resolveReq, rejectReq) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectReq(err);
    };
    const hostHeader = options.host.includes(":") && !options.host.startsWith("[")
      ? `[${options.host}]:${options.port}`
      : `${options.host}:${options.port}`;
    const socket = tlsConnect({
      host: options.host,
      port: options.port,
      rejectUnauthorized: false,
      ...(isIP(options.host) === 0 ? { servername: options.host } : {}),
    });
    const timer = setTimeout(() => {
      socket.destroy();
      fail(new Error(`连接超时（${options.host}:${options.port}），请确认两台设备在同一局域网且防火墙已放行端口`));
    }, timeoutMs);
    socket.once("error", (error) => fail(error));
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate(false);
      const rawFp = cert.fingerprint256 ? normalizeFingerprint(cert.fingerprint256) : (cert.raw ? sha256Hex(cert.raw) : "");
      if (!rawFp || !fingerprintsMatch(rawFp, expected)) {
        socket.destroy();
        fail(new Error("目标主机 TLS 证书指纹不匹配，可能已重置或存在中间人风险，请重新配对"));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      socket.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > 1_000_000) {
          socket.destroy();
          fail(new Error("Response body too large"));
          return;
        }
        chunks.push(chunk);
      });
      socket.once("end", () => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        try {
          const parsedResp = parseHttp1Response(Buffer.concat(chunks));
          let data: unknown = {};
          if (parsedResp.body) {
            try { data = JSON.parse(parsedResp.body); } catch { data = { error: parsedResp.body }; }
          }
          resolveReq({ status: parsedResp.status, data: data as T });
        } catch (error) {
          rejectReq(error instanceof Error ? error : new Error(String(error)));
        }
      });
      const headerLines = [
        `${options.method ?? "GET"} ${options.path} HTTP/1.1`,
        `Host: ${hostHeader}`,
        "Connection: close",
      ];
      if (payload) {
        headerLines.push("Content-Type: application/json");
        headerLines.push(`Content-Length: ${payload.length}`);
      }
      for (const [k, v] of Object.entries(options.headers ?? {})) {
        headerLines.push(`${k}: ${v}`);
      }
      socket.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      if (payload) socket.write(payload);
    });
  });
}

function parseHttp1Response(raw: Buffer): { status: number; headers: Record<string, string>; body: string } {
  const sep = raw.indexOf("\r\n\r\n");
  if (sep < 0) throw new Error("Invalid HTTP response");
  const headLines = raw.subarray(0, sep).toString("latin1").split("\r\n");
  const statusMatch = (headLines[0] ?? "").match(/^HTTP\/\d\.\d\s+(\d{3})/);
  if (!statusMatch) throw new Error("Invalid HTTP status line");
  const headers: Record<string, string> = {};
  for (let i = 1; i < headLines.length; i++) {
    const idx = headLines[i]!.indexOf(":");
    if (idx <= 0) continue;
    const key = headLines[i]!.slice(0, idx).trim().toLowerCase();
    const val = headLines[i]!.slice(idx + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
  }
  const bodyBuf = raw.subarray(sep + 4);
  if (headers["transfer-encoding"]?.toLowerCase().includes("chunked")) {
    return { status: Number(statusMatch[1]), headers, body: decodeChunked(bodyBuf).toString("utf8") };
  }
  return { status: Number(statusMatch[1]), headers, body: bodyBuf.toString("utf8") };
}

function decodeChunked(buf: Buffer): Buffer {
  const parts: Buffer[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const lineEnd = buf.indexOf("\r\n", pos);
    if (lineEnd < 0) break;
    const size = parseInt(buf.subarray(pos, lineEnd).toString("ascii").split(";")[0]!.trim(), 16);
    if (!Number.isFinite(size) || size === 0) break;
    pos = lineEnd + 2;
    parts.push(buf.subarray(pos, pos + size));
    pos += size + 2;
  }
  return Buffer.concat(parts);
}

export async function pairLanHost(input: {
  host: string;
  port: number;
  code: string;
  certFingerprint: string;
  deviceName?: string;
}): Promise<LanPairResponse> {
  const cleanCode = input.code.replace(/[\s-]/g, "");
  if (!/^\d{6}$/.test(cleanCode)) throw new Error("请输入 6 位数字配对码");
  const res = await pinnedJsonRequest<LanPairResponse & { error?: string }>({
    host: input.host.trim(),
    port: input.port,
    path: "/api/lan/pair",
    method: "POST",
    body: {
      code: cleanCode,
      device_name: (input.deviceName?.trim() || hostname().trim() || "Tomia Desktop").slice(0, 64),
    },
    expectedFingerprint: input.certFingerprint,
    timeoutMs: 8000,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.data.error || `配对失败 (HTTP ${res.status})`);
  }
  if (!res.data.device_token || !res.data.device_id || !res.data.host_id) {
    throw new Error("目标主机返回的配对数据不完整");
  }
  return res.data;
}

export function orderedLanRoutes(profile: Pick<LanConnectionProfile, "host" | "port" | "routes">): LanRouteEndpoint[] {
  const seen = new Set<string>();
  const list: LanRouteEndpoint[] = [];
  for (const route of profile.routes ?? []) {
    const key = `${route.host}:${route.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ ...route });
  }
  const primaryKey = `${profile.host}:${profile.port}`;
  if (!seen.has(primaryKey)) list.push({ kind: "lan", host: profile.host, port: profile.port });
  list.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "lan" ? -1 : 1;
    const at = a.lastOkAt ? Date.parse(a.lastOkAt) : 0;
    const bt = b.lastOkAt ? Date.parse(b.lastOkAt) : 0;
    return bt - at;
  });
  return list;
}

export async function resolveBestLanRoute(
  profile: LanConnectionProfile,
  token: string,
): Promise<ResolvedLanConnection> {
  if (!token) throw new Error("局域网连接缺少设备访问令牌，请重新配对");
  const candidates = orderedLanRoutes(profile);
  const errors: string[] = [];
  for (const route of candidates) {
    const started = performance.now();
    try {
      const res = await pinnedJsonRequest<{ ok?: boolean; error?: string }>({
        host: route.host,
        port: route.port,
        path: "/api/auth",
        method: "POST",
        headers: { "x-tomia-client": "web" },
        body: { token },
        expectedFingerprint: profile.certFingerprint,
        timeoutMs: 4500,
      });
      if (res.status === 401) throw new Error("设备令牌已失效或被吊销，请在被控端重新配对");
      if (res.status < 200 || res.status >= 300) throw new Error(res.data.error || `HTTP ${res.status}`);
      const latencyMs = Math.round(performance.now() - started);
      const nowIso = new Date().toISOString();
      const updatedRoute: LanRouteEndpoint = { ...route, lastOkAt: nowIso };
      const updatedRoutes = candidates.map((item) => item.host === route.host && item.port === route.port ? updatedRoute : item);
      const origin = formatOrigin(route.host, route.port);
      return { origin, url: `${origin}/`, route: updatedRoute, latencyMs, updatedRoutes };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("证书指纹不匹配") || message.includes("已失效或被吊销")) throw error;
      errors.push(`${route.host}:${route.port} (${message})`);
    }
  }
  throw new Error(`无法连接到局域网主机「${profile.name}」：${errors.join("；")}`);
}

export function mergeLanRoutes(
  existing: LanRouteEndpoint[],
  incoming: Array<{ kind: "lan" | "tailscale"; host: string; port: number }>,
): LanRouteEndpoint[] {
  const byKey = new Map<string, LanRouteEndpoint>();
  for (const item of existing) byKey.set(`${item.host}:${item.port}`, { ...item });
  for (const item of incoming) {
    const key = `${item.host}:${item.port}`;
    const prev = byKey.get(key);
    byKey.set(key, { kind: item.kind, host: item.host, port: item.port, ...(prev?.lastOkAt ? { lastOkAt: prev.lastOkAt } : {}) });
  }
  return [...byKey.values()];
}
