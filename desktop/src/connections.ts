import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ConnectionProfile, ConnectionStatus, HttpsConnectionProfile, LanConnectionProfile, LanRouteEndpoint, LocalConnectionProfile, SafeConnectionSummary, SshConnectionProfile } from "./types.js";

export interface SecretCipher {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(cipherBase64: string): string;
}

export interface ElectronSafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export function createElectronCipher(safeStorage: ElectronSafeStorageLike): SecretCipher {
  return {
    isAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt: (plain) => safeStorage.encryptString(plain).toString("base64"),
    decrypt: (cipherBase64) => safeStorage.decryptString(Buffer.from(cipherBase64, "base64")),
  };
}

export type ConnectionUpsertInput =
  | { id?: string; kind: "local"; name?: string; dataDir?: string }
  | { id?: string; kind: "ssh"; name: string; host: string; user?: string; port?: number; identityFile?: string; remoteProjectDir?: string; remoteWebPort?: number; token?: string }
  | { id?: string; kind: "https"; name: string; baseUrl: string; token?: string; allowInsecureHttp?: boolean }
  | { id?: string; kind: "lan"; name: string; hostId: string; host: string; port: number; deviceId: string; certFingerprint: string; routes: LanRouteEndpoint[]; token?: string };

interface ConnectionFileShape {
  version: 1;
  connections: ConnectionProfile[];
}

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

export class ConnectionStore {
  private profiles = new Map<string, ConnectionProfile>();

  constructor(private readonly filePath: string, private readonly cipher?: SecretCipher) {
    this.profiles.set("local", { id: "local", name: "本机", kind: "local" });
    this.load();
  }

  list(states?: Map<string, { state: ConnectionStatus; error?: string }>): SafeConnectionSummary[] {
    return [...this.profiles.values()].map((profile) => {
      const state = states?.get(profile.id);
      return {
        id: profile.id,
        name: profile.name,
        kind: profile.kind,
        status: state?.state ?? "idle",
        ...(state?.error ? { error: state.error } : {}),
        detail: detailFor(profile),
        hasToken: profile.kind !== "local" && typeof profile.token === "string" && profile.token.length > 0,
        ...(profile.kind === "lan" ? { hostId: profile.hostId, certFingerprint: profile.certFingerprint, routes: profile.routes } : {}),
      };
    });
  }

  get(id: string): ConnectionProfile | undefined {
    const profile = this.profiles.get(id);
    return profile ? { ...profile } : undefined;
  }

  findLanByHostId(hostId: string): LanConnectionProfile | undefined {
    for (const profile of this.profiles.values()) {
      if (profile.kind === "lan" && profile.hostId === hostId) return { ...profile };
    }
    return undefined;
  }

  updateLanRoutes(id: string, routes: LanRouteEndpoint[], primaryHost?: string, primaryPort?: number): LanConnectionProfile | undefined {
    const existing = this.profiles.get(id);
    if (!existing || existing.kind !== "lan") return undefined;
    const next: LanConnectionProfile = {
      ...existing,
      routes: routes.map((r) => ({ ...r })),
      ...(primaryHost ? { host: primaryHost } : {}),
      ...(primaryPort ? { port: primaryPort } : {}),
    };
    this.profiles.set(id, next);
    this.save();
    return { ...next };
  }

  decryptToken(id: string): string | undefined {
    const profile = this.profiles.get(id);
    if (!profile || profile.kind === "local" || !profile.token) return undefined;
    if (!this.cipher) throw new Error(`Connection ${id} has an encrypted token but no system secret cipher is configured`);
    try {
      return this.cipher.decrypt(profile.token);
    } catch (error) {
      throw new Error(`Failed to decrypt token for connection ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  validate(input: ConnectionUpsertInput): ConnectionProfile {
    if (!input || typeof input !== "object") throw new Error("Connection input must be an object");
    const existing = input.id ? this.profiles.get(input.id) : undefined;
    if (input.id && !existing) throw new Error(`Connection not found: ${input.id}`);
    if (existing && existing.kind !== input.kind) throw new Error(`Connection kind cannot change for ${input.id}`);
    if (input.kind === "local") return this.validateLocal(input, existing as LocalConnectionProfile | undefined);
    if (input.kind === "ssh") return this.validateSsh(input, existing as SshConnectionProfile | undefined);
    if (input.kind === "https") return this.validateHttps(input, existing as HttpsConnectionProfile | undefined);
    if (input.kind === "lan") return this.validateLan(input, existing as LanConnectionProfile | undefined);
    throw new Error(`Unsupported connection kind: ${String((input as { kind?: unknown }).kind)}`);
  }

  upsert(input: ConnectionUpsertInput): ConnectionProfile {
    const profile = this.validate(input);
    this.profiles.set(profile.id, profile);
    this.save();
    return { ...profile };
  }

  remove(id: string): void {
    if (id === "local") throw new Error("The built-in local connection cannot be removed");
    if (!this.profiles.delete(id)) throw new Error(`Connection not found: ${id}`);
    this.save();
  }

  private validateLocal(input: Extract<ConnectionUpsertInput, { kind: "local" }>, existing?: LocalConnectionProfile): LocalConnectionProfile {
    const name = cleanText(input.name ?? existing?.name ?? "本机", "local connection name");
    const dataDir = optionalControlledText(input.dataDir ?? existing?.dataDir, "dataDir");
    return { id: "local", kind: "local", name, ...(dataDir ? { dataDir } : {}) };
  }

  private validateSsh(input: Extract<ConnectionUpsertInput, { kind: "ssh" }>, existing?: SshConnectionProfile): SshConnectionProfile {
    const id = input.id ?? `conn-${randomUUID()}`;
    const name = cleanText(input.name, "SSH connection name");
    const host = cleanText(input.host, "SSH host");
    validateSshTokenish(host, "SSH host");
    const user = optionalControlledText(input.user, "SSH user");
    if (user) validateSshTokenish(user, "SSH user");
    const port = input.port === undefined ? existing?.port ?? 22 : validatePort(input.port, "SSH port");
    const remoteWebPort = input.remoteWebPort === undefined || input.remoteWebPort === null ? existing?.remoteWebPort : validatePort(input.remoteWebPort, "remoteWebPort");
    const identityFile = optionalControlledText(input.identityFile ?? existing?.identityFile, "identityFile");
    const remoteProjectDir = optionalControlledText(input.remoteProjectDir ?? existing?.remoteProjectDir, "remoteProjectDir");
    const token = this.encodeToken(input.token, existing);
    return {
      id,
      kind: "ssh",
      name,
      host,
      ...(user ? { user } : {}),
      port,
      ...(identityFile ? { identityFile } : {}),
      ...(remoteProjectDir ? { remoteProjectDir } : {}),
      ...(remoteWebPort ? { remoteWebPort } : {}),
      ...(token ? { token } : {}),
    };
  }

  private validateHttps(input: Extract<ConnectionUpsertInput, { kind: "https" }>, existing?: HttpsConnectionProfile): HttpsConnectionProfile {
    const id = input.id ?? `conn-${randomUUID()}`;
    const name = cleanText(input.name, "HTTPS connection name");
    const baseUrl = normalizeBaseUrl(input.baseUrl, input.allowInsecureHttp === true);
    const token = this.encodeToken(input.token, existing);
    if (!token) throw new Error("HTTPS connections require a non-empty access token");
    return { id, kind: "https", name, baseUrl, token, ...(input.allowInsecureHttp === true ? { allowInsecureHttp: true } : {}) };
  }

  private validateLan(input: Extract<ConnectionUpsertInput, { kind: "lan" }>, existing?: LanConnectionProfile): LanConnectionProfile {
    const id = input.id ?? `conn-${randomUUID()}`;
    const name = cleanText(input.name, "LAN connection name");
    const hostId = cleanText(input.hostId, "LAN hostId");
    const host = cleanText(input.host, "LAN host");
    validateSshTokenish(host, "LAN host");
    const port = validatePort(input.port, "LAN port");
    const deviceId = cleanText(input.deviceId, "LAN deviceId");
    const certFingerprint = input.certFingerprint.replace(/:/g, "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(certFingerprint)) throw new Error("LAN certFingerprint must be a 64-character SHA-256 hex digest");
    const routes: LanRouteEndpoint[] = (Array.isArray(input.routes) ? input.routes : [])
      .filter((r) => r && (r.kind === "lan" || r.kind === "tailscale") && typeof r.host === "string" && r.host.trim() && Number.isInteger(r.port) && r.port >= 1 && r.port <= 65535)
      .map((r) => ({ kind: r.kind, host: r.host.trim(), port: r.port, ...(typeof r.lastOkAt === "string" ? { lastOkAt: r.lastOkAt } : {}) }));
    if (!routes.some((r) => r.host === host && r.port === port)) routes.unshift({ kind: "lan", host, port });
    const token = this.encodeToken(input.token, existing);
    if (!token) throw new Error("LAN connections require a non-empty device token");
    return { id, kind: "lan", name, hostId, host, port, deviceId, certFingerprint, routes, token };
  }

  private encodeToken(rawToken: string | undefined, existing?: SshConnectionProfile | HttpsConnectionProfile | LanConnectionProfile): string | undefined {
    if (rawToken === undefined || rawToken === "") return existing?.token;
    if (!rawToken.trim() || CONTROL_CHARS.test(rawToken)) throw new Error("Access token must be non-empty and must not contain control characters");
    if (!this.cipher || !this.cipher.isAvailable()) throw new Error("System secure storage is unavailable; refusing to save a plaintext token");
    return this.cipher.encrypt(rawToken);
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
    } catch (error) {
      throw new Error(`Failed to parse connections file ${this.filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const shape = parsed as Partial<ConnectionFileShape>;
    if (!Array.isArray(shape.connections)) throw new Error(`Invalid connections file ${this.filePath}: missing connections array`);
    for (const item of shape.connections) {
      if (!item || typeof item.id !== "string" || (item.kind !== "local" && item.kind !== "ssh" && item.kind !== "https" && item.kind !== "lan")) {
        throw new Error(`Invalid connection entry in ${this.filePath}`);
      }
      if (item.kind === "local") this.profiles.set("local", { ...item, id: "local", kind: "local" });
      else this.profiles.set(item.id, { ...item });
    }
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const payload: ConnectionFileShape = { version: 1, connections: [...this.profiles.values()] };
    writeFileSync(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    if (process.platform !== "win32") chmodSync(this.filePath, 0o600);
  }
}

function cleanText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  const cleaned = value.trim();
  if (CONTROL_CHARS.test(cleaned)) throw new Error(`${label} must not contain control characters`);
  return cleaned;
}

function optionalControlledText(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  if (CONTROL_CHARS.test(value)) throw new Error(`${label} must not contain control characters`);
  return value.trim() || undefined;
}

function validateSshTokenish(value: string, label: string): void {
  if (value.startsWith("-")) throw new Error(`${label} must not start with '-'`);
  if (/\s/.test(value)) throw new Error(`${label} must not contain whitespace`);
}

function validatePort(value: unknown, label: string): number {
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 65535) throw new Error(`${label} must be an integer between 1 and 65535`);
  return Number(value);
}

function normalizeBaseUrl(raw: unknown, allowInsecureHttp: boolean): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("baseUrl must be a non-empty URL");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("baseUrl must be a valid URL");
  }
  if (url.protocol !== "https:" && !(allowInsecureHttp && url.protocol === "http:")) {
    throw new Error("HTTPS connections require https:// unless allowInsecureHttp is enabled");
  }
  return url.toString().replace(/\/+$/, "");
}

function detailFor(profile: ConnectionProfile): string | undefined {
  if (profile.kind === "ssh") return `${profile.user ? `${profile.user}@` : ""}${profile.host}:${profile.port ?? 22}`;
  if (profile.kind === "https") return profile.baseUrl;
  if (profile.kind === "lan") return `${profile.host}:${profile.port}`;
  return profile.dataDir;
}
