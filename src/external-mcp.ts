import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import type { McpServerConfig as ClaudeMcpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type { McpExtensionOptions } from "@earendil-works/pi-coding-agent";
import { resolveMagpieConfigDir } from "./discovery.js";
import type { DiscoveredMcpServer, EngineName, ExternalMcpOrigin, ExternalMcpServer } from "./types.js";

type PiLoadedMcpConfig = ReturnType<NonNullable<McpExtensionOptions["loadConfig"]>>;
type PiMcpServerEntry = PiLoadedMcpConfig["servers"][number];

const RESERVED_NAMES = new Set(["tomia"]);
const PI_VALID_NAME = /^[A-Za-z0-9_-]+$/;

export function parseJsonMcpServers(raw: string, source: string, origin?: ExternalMcpOrigin): ExternalMcpServer[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return [];
  const servers: ExternalMcpServer[] = [];
  for (const [name, value] of Object.entries(parsed.mcpServers)) {
    const server = normalizeServer(name, value, source, origin);
    if (server) servers.push(server);
  }
  return servers;
}

export function parseMagpieLibraryMcpServers(raw: string, source: string): ExternalMcpServer[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const servers: ExternalMcpServer[] = [];
  if (Array.isArray(parsed.mcp)) {
    for (const item of parsed.mcp) {
      if (!isRecord(item)) continue;
      const name = typeof item.name === "string" ? item.name : (typeof item.id === "string" ? item.id : "");
      const server = normalizeServer(name, item, source, "magpie");
      if (server) servers.push(server);
    }
    return servers;
  }
  const mapSource = isRecord(parsed.mcpServers) ? parsed.mcpServers : (isRecord(parsed.servers) ? parsed.servers : undefined);
  if (mapSource) {
    for (const [name, value] of Object.entries(mapSource)) {
      const server = normalizeServer(name, value, source, "magpie");
      if (server) servers.push(server);
    }
  }
  return servers;
}

export function parseCodexTomlMcpServers(raw: string, source: string, origin?: ExternalMcpOrigin): ExternalMcpServer[] {
  const entries = new Map<string, Record<string, unknown>>();
  let currentName: string | undefined;
  let currentSubtable: "env" | "http_headers" | undefined;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      const header = line.slice(1, -1).trim();
      const match = matchCodexMcpHeader(header);
      if (match) {
        currentName = match.name;
        currentSubtable = match.subtable;
        if (!entries.has(currentName)) entries.set(currentName, {});
      } else {
        currentName = undefined;
        currentSubtable = undefined;
      }
      continue;
    }
    if (!currentName) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = unquoteTomlKey(line.slice(0, eq).trim());
    const val = parseTomlValue(line.slice(eq + 1).trim());
    if (val === undefined) continue;
    const entry = entries.get(currentName)!;
    if (currentSubtable) {
      const table = isRecord(entry[currentSubtable]) ? entry[currentSubtable] as Record<string, unknown> : {};
      table[key] = val;
      entry[currentSubtable] = table;
    } else {
      entry[key] = val;
    }
  }
  const servers: ExternalMcpServer[] = [];
  for (const [name, rawEntry] of entries) {
    const server = normalizeServer(name, rawEntry, source, origin);
    if (server) servers.push(server);
  }
  return servers;
}

export function discoverExternalMcpServers(options?: {
  cwd?: string;
  home?: string;
  xdgConfigHome?: string;
}): ExternalMcpServer[] {
  const home = options?.home ?? homedir();
  const magpieDir = resolveMagpieConfigDir(home, options?.xdgConfigHome);
  const sources: Array<{ file: string; kind: "json" | "toml" | "magpie-library"; origin: ExternalMcpOrigin }> = [
    { file: resolve(home, ".codex/config.toml"), kind: "toml", origin: "codex" },
    { file: resolve(home, ".pi/agent/mcp.json"), kind: "json", origin: "pi" },
    { file: resolve(home, ".claude/mcp.json"), kind: "json", origin: "claude" },
    { file: resolve(home, ".claude.json"), kind: "json", origin: "claude" },
    { file: resolve(magpieDir, "mcp.json"), kind: "json", origin: "magpie" },
    { file: resolve(magpieDir, "library.json"), kind: "magpie-library", origin: "magpie" },
  ];
  if (options?.cwd) {
    sources.push(
      { file: resolve(options.cwd, ".mcp.json"), kind: "json", origin: "project" },
      { file: resolve(options.cwd, ".pi/mcp.json"), kind: "json", origin: "project" },
    );
  }
  const merged = new Map<string, ExternalMcpServer>();
  for (const { file, kind, origin } of sources) {
    if (!existsSync(file)) continue;
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const list = kind === "toml"
      ? parseCodexTomlMcpServers(raw, file, origin)
      : kind === "magpie-library"
        ? parseMagpieLibraryMcpServers(raw, file)
        : parseJsonMcpServers(raw, file, origin);
    for (const server of list) {
      if (server.transport === "stdio" && server.command && isAbsolute(server.command) && !existsSync(server.command)) {
        continue;
      }
      merged.set(server.name, server);
    }
  }
  return [...merged.values()];
}

interface MagpieMcpHubMeta {
  title?: string;
  description?: string;
  tool_count?: number;
}

function readMagpieMcpHubMeta(magpieDir: string): Map<string, MagpieMcpHubMeta> {
  const result = new Map<string, MagpieMcpHubMeta>();
  const file = resolve(magpieDir, "mcp-hub-servers.json");
  if (!existsSync(file)) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return result;
  }
  if (!isRecord(parsed)) return result;
  for (const [name, value] of Object.entries(parsed)) {
    if (!isRecord(value)) continue;
    const title = typeof value.title === "string" && value.title.trim() ? value.title.trim() : undefined;
    const description = typeof value.says === "string" && value.says.trim() ? value.says.trim() : undefined;
    const toolCount = Array.isArray(value.tools) ? value.tools.length : undefined;
    result.set(name, {
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(toolCount !== undefined ? { tool_count: toolCount } : {}),
    });
  }
  return result;
}

function sanitizeMcpTarget(server: ExternalMcpServer): string | undefined {
  if (server.url) {
    try {
      const parsed = new URL(server.url);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return undefined;
    }
  }
  if (server.command) return basename(server.command);
  return undefined;
}

function computeSkippedEngines(server: ExternalMcpServer): Array<{ engine: EngineName; reason: string }> {
  const skipped: Array<{ engine: EngineName; reason: string }> = [];
  if (server.transport === "sse") {
    skipped.push({ engine: "codex", reason: "Codex 不支持 SSE 传输" });
    skipped.push({ engine: "pi", reason: "Pi 不支持 SSE 传输" });
  } else if (!PI_VALID_NAME.test(server.name)) {
    skipped.push({ engine: "pi", reason: "服务名含 Pi 不支持的字符" });
  }
  return skipped;
}

const ORIGIN_SORT_ORDER: Record<ExternalMcpOrigin, number> = {
  magpie: 0,
  project: 1,
  claude: 2,
  codex: 3,
  pi: 4,
};

export function discoverSafeExternalMcpServers(options?: {
  cwd?: string;
  home?: string;
  xdgConfigHome?: string;
}): DiscoveredMcpServer[] {
  const home = options?.home ?? homedir();
  const magpieDir = resolveMagpieConfigDir(home, options?.xdgConfigHome);
  const metaMap = readMagpieMcpHubMeta(magpieDir);
  return discoverExternalMcpServers(options)
    .map((server): DiscoveredMcpServer => {
      const origin = server.origin ?? "magpie";
      const meta = metaMap.get(server.name);
      const target = sanitizeMcpTarget(server);
      const skipped = computeSkippedEngines(server);
      return {
        name: server.name,
        transport: server.transport,
        origin,
        ...(target ? { target } : {}),
        ...(meta?.title ? { title: meta.title } : {}),
        ...(meta?.description ? { description: meta.description } : {}),
        ...(meta?.tool_count !== undefined ? { tool_count: meta.tool_count } : {}),
        ...(skipped.length > 0 ? { skipped_engines: skipped } : {}),
      };
    })
    .sort((a, b) => (ORIGIN_SORT_ORDER[a.origin] - ORIGIN_SORT_ORDER[b.origin]) || a.name.localeCompare(b.name));
}

export function toClaudeMcpServers(
  servers: ExternalMcpServer[],
  tomia?: { url: string; token: string },
  env: Record<string, string> = process.env as Record<string, string>,
): Record<string, ClaudeMcpServerConfig> | undefined {
  const result: Record<string, ClaudeMcpServerConfig> = {};
  for (const server of servers) {
    if (RESERVED_NAMES.has(server.name)) continue;
    if (server.transport === "stdio" && server.command) {
      result[server.name] = {
        type: "stdio",
        command: server.command,
        ...(server.args?.length ? { args: server.args } : {}),
        ...(server.env ? { env: server.env } : {}),
      };
    } else if ((server.transport === "http" || server.transport === "sse") && server.url) {
      const headers = resolveHttpHeaders(server, env);
      result[server.name] = {
        type: server.transport,
        url: server.url,
        ...(headers ? { headers } : {}),
      };
    }
  }
  if (tomia) {
    result.tomia = { type: "http", url: tomia.url, headers: { Authorization: `Bearer ${tomia.token}` } };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function toCodexMcpServers(
  servers: ExternalMcpServer[],
  tomia?: { url: string; required: boolean; timeoutSec?: number },
): Record<string, Record<string, unknown>> | undefined {
  const result: Record<string, Record<string, unknown>> = {};
  for (const server of servers) {
    if (RESERVED_NAMES.has(server.name)) continue;
    if (server.transport === "stdio" && server.command) {
      result[server.name] = {
        command: server.command,
        ...(server.args?.length ? { args: server.args } : {}),
        ...(server.env ? { env: server.env } : {}),
        ...(server.cwd ? { cwd: server.cwd } : {}),
        enabled: true,
        required: false,
        ...(server.timeout_sec ? { tool_timeout_sec: server.timeout_sec } : {}),
      };
    } else if (server.transport === "http" && server.url) {
      result[server.name] = {
        url: server.url,
        ...(server.headers ? { http_headers: server.headers } : {}),
        ...(server.bearer_token_env_var ? { bearer_token_env_var: server.bearer_token_env_var } : {}),
        enabled: true,
        required: false,
        ...(server.timeout_sec ? { tool_timeout_sec: server.timeout_sec } : {}),
      };
    }
  }
  if (tomia) {
    result.tomia = {
      url: tomia.url,
      bearer_token_env_var: "TOMIA_SESSION_TOKEN",
      enabled: true,
      required: tomia.required,
      startup_timeout_sec: 10,
      ...(tomia.timeoutSec ? { tool_timeout_sec: tomia.timeoutSec } : {}),
    };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function toPiMcpConfig(
  servers: ExternalMcpServer[],
  env: Record<string, string> = process.env as Record<string, string>,
): PiLoadedMcpConfig {
  const entries: PiMcpServerEntry[] = [];
  for (const server of servers) {
    if (RESERVED_NAMES.has(server.name) || !PI_VALID_NAME.test(server.name)) continue;
    if (server.transport === "stdio" && server.command) {
      entries.push({
        name: server.name,
        source: server.source,
        scope: "global",
        config: {
          command: server.command,
          ...(server.args?.length ? { args: server.args } : {}),
          ...(server.env ? { env: server.env } : {}),
          ...(server.cwd ? { cwd: server.cwd } : {}),
          exposure: "direct",
          ...(server.timeout_sec ? { timeout: server.timeout_sec } : {}),
        },
      });
    } else if (server.transport === "http" && server.url) {
      const headers = resolveHttpHeaders(server, env);
      entries.push({
        name: server.name,
        source: server.source,
        scope: "global",
        config: {
          url: server.url,
          ...(headers ? { headers } : {}),
          exposure: "direct",
          ...(server.timeout_sec ? { timeout: server.timeout_sec } : {}),
        },
      });
    }
  }
  return { servers: entries, autoEnableCodemode: false, errors: [] };
}

export function toAcpMcpServers(
  servers: ExternalMcpServer[],
  tomia?: { url: string; token: string },
  env: Record<string, string> = process.env as Record<string, string>,
) {
  const list: Array<
    | { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> }
    | { type: "sse"; name: string; url: string; headers: Array<{ name: string; value: string }> }
    | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  > = [];
  for (const server of servers) {
    if (RESERVED_NAMES.has(server.name)) continue;
    if (server.transport === "stdio" && server.command) {
      list.push({
        name: server.name,
        command: server.command,
        args: server.args ?? [],
        env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
      });
    } else if ((server.transport === "http" || server.transport === "sse") && server.url) {
      const headers = resolveHttpHeaders(server, env) ?? {};
      list.push({
        type: server.transport,
        name: server.name,
        url: server.url,
        headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
      });
    }
  }
  if (tomia) {
    list.push({
      type: "http",
      name: "tomia",
      url: tomia.url,
      headers: [{ name: "Authorization", value: `Bearer ${tomia.token}` }],
    });
  }
  return list;
}

function resolveHttpHeaders(server: ExternalMcpServer, env: Record<string, string>): Record<string, string> | undefined {
  const headers: Record<string, string> = { ...(server.headers ?? {}) };
  if (server.bearer_token_env_var && !Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) {
    const token = env[server.bearer_token_env_var];
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function normalizeServer(rawName: string, value: unknown, source: string, origin?: ExternalMcpOrigin): ExternalMcpServer | undefined {
  const name = rawName.trim();
  if (!name || RESERVED_NAMES.has(name) || !isRecord(value)) return undefined;
  if (value.enabled === false || value.disabled === true) return undefined;
  const rawTypeSource = typeof value.type === "string" && value.type.trim()
    ? value.type
    : (typeof value.transport === "string" ? value.transport : "");
  const rawType = rawTypeSource.trim().toLowerCase().replace(/^streamable[-_]?http$/, "http");
  const command = typeof value.command === "string" && value.command.trim() ? value.command.trim() : undefined;
  const url = typeof value.url === "string" && value.url.trim() ? value.url.trim() : undefined;
  const timeoutSec = positiveNumber(value.tool_timeout_sec) ?? positiveNumber(value.timeout);
  if (command && (rawType === "" || rawType === "stdio")) {
    const args = Array.isArray(value.args) ? value.args.filter((item): item is string => typeof item === "string") : undefined;
    const env = stringMap(value.env);
    const cwd = typeof value.cwd === "string" && value.cwd.trim() ? value.cwd.trim() : undefined;
    return {
      name,
      transport: "stdio",
      command,
      ...(args?.length ? { args } : {}),
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      ...(timeoutSec ? { timeout_sec: timeoutSec } : {}),
      source,
      ...(origin ? { origin } : {}),
    };
  }
  if (url) {
    const transport: "http" | "sse" = rawType === "sse" ? "sse" : "http";
    const headers = stringMap(value.headers) ?? stringMap(value.http_headers);
    const bearer = typeof value.bearer_token_env_var === "string" && value.bearer_token_env_var.trim()
      ? value.bearer_token_env_var.trim()
      : undefined;
    return {
      name,
      transport,
      url,
      ...(headers ? { headers } : {}),
      ...(bearer ? { bearer_token_env_var: bearer } : {}),
      ...(timeoutSec ? { timeout_sec: timeoutSec } : {}),
      source,
      ...(origin ? { origin } : {}),
    };
  }
  return undefined;
}

function matchCodexMcpHeader(header: string): { name: string; subtable?: "env" | "http_headers" } | undefined {
  if (!header.startsWith("mcp_servers.")) return undefined;
  const rest = header.slice("mcp_servers.".length);
  const parts = splitTomlDottedPath(rest);
  if (parts.length === 1 && parts[0]) return { name: parts[0] };
  if (parts.length === 2 && parts[0] && (parts[1] === "env" || parts[1] === "http_headers")) {
    return { name: parts[0], subtable: parts[1] };
  }
  return undefined;
}

function splitTomlDottedPath(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ".") {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function unquoteTomlKey(key: string): string {
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    return key.slice(1, -1);
  }
  return key;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function parseTomlValue(raw: string): unknown {
  if (!raw) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
  }
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  if (raw.startsWith("[") && raw.endsWith("]")) {
    try { return JSON.parse(raw); } catch {
      const inner = raw.slice(1, -1).trim();
      if (!inner) return [];
      return splitTomlList(inner).map((item) => parseTomlValue(item.trim())).filter((item) => item !== undefined);
    }
  }
  if (raw.startsWith("{") && raw.endsWith("}")) {
    const inner = raw.slice(1, -1).trim();
    const table: Record<string, unknown> = {};
    if (!inner) return table;
    for (const part of splitTomlList(inner)) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const k = unquoteTomlKey(part.slice(0, eq).trim());
      const v = parseTomlValue(part.slice(eq + 1).trim());
      if (v !== undefined) table[k] = v;
    }
    return table;
  }
  return undefined;
}

function splitTomlList(input: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"' && i + 1 < input.length) current += input[++i]!;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; }
    else if (ch === "[" || ch === "{") { depth++; current += ch; }
    else if (ch === "]" || ch === "}") { depth--; current += ch; }
    else if (ch === "," && depth === 0) { items.push(current); current = ""; }
    else current += ch;
  }
  if (current.trim()) items.push(current);
  return items;
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") out[key] = item;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
