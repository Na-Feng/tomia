import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import type { ArtifactStore } from "./artifacts.js";
import { git, isGitRepository } from "./git.js";
import type { ContextAttachment, GitContextSource } from "./types.js";

const MAX_GIT_CONTEXT_BYTES = 256 * 1024;
const MAX_URL_BODY_BYTES = 2 * 1024 * 1024;

export async function listGitContextSources(cwd: string): Promise<GitContextSource[]> {
  if (!existsSync(cwd) || !await isGitRepository(cwd)) return [];
  const sources: GitContextSource[] = [
    { id: "unstaged", kind: "unstaged", label: "工作区未提交 Diff", detail: "git diff" },
    { id: "staged", kind: "staged", label: "暂存区 Diff", detail: "git diff --cached" },
  ];
  try {
    const log = await git(cwd, ["log", "-n", "10", "--pretty=format:%h%x09%s"]);
    for (const line of log.split("\n")) {
      const [ref, ...rest] = line.split("\t");
      const subject = rest.join("\t").trim();
      if (!ref || !/^[0-9a-fA-F]{4,40}$/.test(ref.trim())) continue;
      sources.push({ id: `commit:${ref.trim()}`, kind: "commit", label: subject || ref.trim(), detail: `commit ${ref.trim()}`, ref: ref.trim() });
    }
  } catch { /* no commits yet */ }
  return sources;
}

export async function materializeGitContext(cwd: string, input: { kind: "unstaged" | "staged" | "commit"; ref?: string }, artifacts: ArtifactStore): Promise<ContextAttachment> {
  if (!existsSync(cwd) || !await isGitRepository(cwd)) throw new Error(`Not a git repository: ${cwd}`);
  let args: string[];
  let name: string;
  if (input.kind === "unstaged") { args = ["diff"]; name = "git-diff-unstaged"; }
  else if (input.kind === "staged") { args = ["diff", "--cached"]; name = "git-diff-staged"; }
  else {
    const ref = (input.ref ?? "").trim();
    if (!/^[0-9a-fA-F]{4,40}$/.test(ref)) throw new Error(`Invalid commit ref: ${ref || "(empty)"}`);
    args = ["show", "--stat", "--patch", ref];
    name = `git-show-${ref}`;
  }
  const output = await git(cwd, args, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.pager", GIT_CONFIG_VALUE_0: "cat" });
  const truncated = Buffer.byteLength(output) > MAX_GIT_CONTEXT_BYTES;
  const content = (truncated ? output.slice(0, MAX_GIT_CONTEXT_BYTES) : output) || "(无代码变更)";
  const artifact = artifacts.put("context", content, "user");
  return {
    uri: artifact.uri,
    name,
    kind: "git",
    mime_type: "text/x-diff",
    size: Buffer.byteLength(output),
    line_count: content.split("\n").length,
    preview: content.slice(0, 1200),
    truncated,
  };
}

export function isPrivateIpAddress(ip: string): boolean {
  const v6 = ip.toLowerCase();
  if (v6.includes(":")) {
    if (v6 === "::" || v6 === "::1") return true;
    if (v6.startsWith("::ffff:")) return isPrivateIpAddress(v6.slice(7));
    const first = parseInt(v6.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return true;
    if ((first & 0xffc0) === 0xfe80) return true;
    return false;
  }
  const parts = ip.split(".").map((part) => parseInt(part, 10));
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isIpLiteral(host: string): boolean {
  return /^[0-9.]+$/.test(host) || host.includes(":");
}

export async function validateSafeFetchUrl(rawUrl: string, lookupFn: (host: string) => Promise<string[]> = async (host) => (await dnsLookup(host, { all: true })).map((entry) => entry.address)): Promise<URL> {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error(`无效的 URL：${rawUrl}`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`仅支持 http/https URL（收到 ${url.protocol}）`);
  if (url.username || url.password) throw new Error("URL 不允许携带凭据");
  const host = url.hostname.toLowerCase();
  if (!host) throw new Error("URL 缺少主机名");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error(`目标主机 ${host} 属于本地或内网地址，已拦截`);
  }
  if (isIpLiteral(host.replace(/^\[|\]$/g, ""))) {
    if (isPrivateIpAddress(host.replace(/^\[|\]$/g, ""))) throw new Error(`目标 IP ${host} 属于内网/保留地址，已拦截`);
    return url;
  }
  let addresses: string[];
  try { addresses = await lookupFn(host); } catch { throw new Error(`无法解析主机名：${host}`); }
  if (addresses.length === 0) throw new Error(`无法解析主机名：${host}`);
  for (const address of addresses) {
    if (isPrivateIpAddress(address)) throw new Error(`主机 ${host} 解析到内网地址 ${address}，已拦截`);
  }
  return url;
}

const HTML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

export function htmlToReadableText(html: string): string {
  let text = html.replace(/<!--[\s\S]*?-->/g, "");
  text = text.replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, "");
  text = text.replace(/<h([1-6])[^>]*>/gi, "\n\n" );
  text = text.replace(/<\/(h[1-6]|p|div|li|tr|pre|blockquote|section|article|header|footer|table|ul|ol)>/gi, "\n");
  text = text.replace(/<(br|hr)[^>]*\/?>/gi, "\n");
  text = text.replace(/<li[^>]*>/gi, "\n- ");
  text = text.replace(/<[^>]+>/g, "");
  text = text.replace(/&([a-zA-Z0-9#]+);/g, (entity, name: string) => {
    if (name.startsWith("#x")) return String.fromCharCode(parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCharCode(parseInt(name.slice(1), 10));
    return HTML_ENTITIES[name] ?? entity;
  });
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/^[ \t]+/gm, "").trim();
}

const ALLOWED_CONTENT_TYPES = ["text/", "application/json", "application/xml", "application/xhtml+xml", "application/javascript", "application/typescript"];

interface FetchLimits {
  fetcher?: typeof fetch;
  lookup?: (host: string) => Promise<string[]>;
  timeoutMs?: number;
  idleTimeoutMs?: number;
}

async function readBodyWithLimits(response: Response, signal: AbortSignal, maxBytes: number, idleTimeoutMs: number): Promise<{ buffer: Buffer; total: number }> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("响应缺少正文");
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new Error(`抓取超时（${idleTimeoutMs}ms 内未完成读取）`);
      let idleTimer: NodeJS.Timeout | undefined;
      const idle = new Promise<never>((_, reject) => {
        idleTimer = setTimeout(() => reject(new Error(`响应正文读取空闲超时（${idleTimeoutMs}ms）`)), idleTimeoutMs);
      });
      let result;
      try {
        result = await Promise.race([reader.read(), idle]);
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
      }
      if (result.done) break;
      total += result.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`响应正文超过 ${maxBytes} 字节上限`);
      }
      chunks.push(Buffer.from(result.value));
    }
  } finally {
    reader.releaseLock();
  }
  return { buffer: Buffer.concat(chunks), total };
}

export async function fetchUrlContext(rawUrl: string, artifacts: ArtifactStore, options: FetchLimits = {}): Promise<ContextAttachment> {
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 3_000;
  let current = rawUrl;
  let response: Response | undefined;
  for (let redirects = 0; redirects <= 3; redirects++) {
    const validated = await validateSafeFetchUrl(current, options.lookup);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetcher(validated, { redirect: "manual", signal: controller.signal });
    } catch (error) {
      clearTimeout(timer);
      throw controller.signal.aborted ? new Error(`抓取超时（${timeoutMs}ms）`) : error;
    }
    if (res.status >= 300 && res.status < 400) {
      clearTimeout(timer);
      const location = res.headers.get("location");
      if (!location) throw new Error(`重定向缺少 Location 头（HTTP ${res.status}）`);
      current = new URL(location, validated).toString();
      continue;
    }
    response = res;
    try {
      if (!response.ok) throw new Error(`抓取失败：HTTP ${response.status}`);
      const contentType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (contentType && !ALLOWED_CONTENT_TYPES.some((allowed) => contentType.startsWith(allowed))) {
        throw new Error(`不支持的内容类型：${contentType}`);
      }
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > MAX_URL_BODY_BYTES) {
        throw new Error(`响应正文超过 ${MAX_URL_BODY_BYTES} 字节上限`);
      }
      const body = await readBodyWithLimits(response, controller.signal, MAX_URL_BODY_BYTES, idleTimeoutMs);
      return finishUrlContext(current, rawUrl, contentType, body.total, body.buffer, artifacts);
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`抓取超时（${timeoutMs}ms）`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error("重定向次数过多（>3）");
}

function finishUrlContext(current: string, rawUrl: string, contentType: string, total: number, body: Buffer, artifacts: ArtifactStore): ContextAttachment {
  const raw = body.toString("utf8");
  let text = contentType.includes("html") || contentType === "" ? htmlToReadableText(raw) : raw.trim();
  if (!text) text = `[${rawUrl} 未提取到可读文本内容]`;
  const truncated = text.length > 16000;
  const stored = truncated ? text.slice(0, 16000) : text;
  const artifact = artifacts.put("context", stored, "user");
  const host = new URL(current).hostname;
  return {
    uri: artifact.uri,
    name: host + (new URL(current).pathname === "/" ? "" : new URL(current).pathname.slice(0, 60)),
    kind: "url",
    mime_type: contentType || "text/html",
    size: total,
    line_count: stored.split("\n").length,
    preview: stored.slice(0, 1200),
    truncated,
  };
}
