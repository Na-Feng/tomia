import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { detectImageMime, MAX_IMAGE_BYTES, mimeExtension, type ArtifactStore } from "./artifacts.js";
import type { Database } from "./db.js";
import type { Logger } from "./log.js";
import type { AssistantTurnMetrics, DiscoveredModel, ImageAttachment, ResolvedImageAttachment, ThreadRecord, Usage } from "./types.js";

export const IMAGE_OUTPUT_FORMATS = ["png", "jpeg", "webp", "gif"] as const;
export type ImageOutputFormat = (typeof IMAGE_OUTPUT_FORMATS)[number];

const IMAGE_MODEL_RE = /(?:^|[\/_-])(?:gpt-image|chatgpt-image|dall-e|imagen|flux|seedream|sdxl|stable-diffusion|midjourney|ideogram|recraft|kolors|cogview|wanx|jimeng|kling-image|nano-banana|gemini-[\w.-]*image|gpt-4o-image)(?:$|[\/_.-]|\d)/i;
export const PURE_IMAGES_API_MODEL_RE = /(?:gpt-image|chatgpt-image|dall-e|imagen|flux|sdxl|stable-diffusion|seedream|kolors|cogview|wanx|jimeng|recraft|ideogram)/i;
export const GPT_IMAGE_MODEL_RE = /(?:^|[\/_-])(?:gpt-image|chatgpt-image)(?:$|[\/_.-]|\d)/i;
export const CHAT_IMAGE_MODEL_RE = /(?:gemini-[\w.-]*image|gpt-4o-image|nano-banana)/i;
const imageEndpointPreference = new Map<string, "images" | "chat">();
const DATA_IMAGE_MD_RE = /!\[([^\]]*)\]\((data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+))\)/gi;
const BARE_DATA_IMAGE_RE = /data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]{64,})/gi;
const MD_URL_IMAGE_RE = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/gi;

export function isKnownImageModelId(modelId?: string): boolean {
  if (!modelId?.trim()) return false;
  return IMAGE_MODEL_RE.test(modelId.trim());
}

export function isMagpieImageModel(modelId?: string, discovered?: DiscoveredModel): boolean {
  if (discovered?.outputs_image) return true;
  return isKnownImageModelId(modelId);
}

export function storeBase64Image(
  data: string,
  _mimeType: string | undefined,
  artifacts: ArtifactStore,
  producer: string,
  name?: string,
): ImageAttachment | undefined {
  const cleaned = data.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
  if (!cleaned) return undefined;
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return undefined;
  try {
    return artifacts.putImage(bytes, producer, resolveImageFilename(name, bytes));
  } catch {
    return undefined;
  }
}

export function materializeInlineDataImages(
  text: string,
  artifacts: ArtifactStore,
  producer: string,
): { text: string; images: ImageAttachment[] } {
  if (!text.includes("data:image/")) return { text, images: [] };
  const images: ImageAttachment[] = [];
  const seen = new Set<string>();
  const record = (att: ImageAttachment | undefined): ImageAttachment | undefined => {
    if (!att) return undefined;
    if (!seen.has(att.uri)) {
      seen.add(att.uri);
      images.push(att);
    }
    return att;
  };
  let next = text.replace(DATA_IMAGE_MD_RE, (full, alt: string, _uri: string, b64: string) => {
    const att = record(storeBase64Image(b64, undefined, artifacts, producer, safeName(alt)));
    if (!att) return full;
    return `![${alt || "Generated Image"}](/api/artifact/raw?uri=${encodeURIComponent(att.uri)})`;
  });
  next = next.replace(BARE_DATA_IMAGE_RE, (full, b64: string) => {
    const att = record(storeBase64Image(b64, undefined, artifacts, producer, "generated.png"));
    if (!att) return full;
    return `![Generated Image](/api/artifact/raw?uri=${encodeURIComponent(att.uri)})`;
  });
  return { text: next, images };
}


export async function executeDirectImageTurn(options: {
  db: Database;
  log: Logger;
  thread: ThreadRecord;
  turnKey: string;
  prompt: string;
  inputImages?: ResolvedImageAttachment[];
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  sourceLabel?: string;
  discovered?: DiscoveredModel;
  artifacts: ArtifactStore;
  signal: AbortSignal;
}): Promise<void> {
  const { db, thread } = options;
  const started = Date.now();
  try {
    const result = await generateMagpieImage({
      baseUrl: options.baseUrl,
      model: thread.model ?? "",
      prompt: options.prompt,
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.sourceLabel ? { sourceLabel: options.sourceLabel } : {}),
      ...(options.inputImages?.length ? { inputImages: options.inputImages } : {}),
      ...(options.discovered?.native_endpoints ? { nativeEndpoints: options.discovered.native_endpoints } : {}),
      artifacts: options.artifacts,
      producer: "assistant",
      signal: options.signal,
    });
    const rawText = result.text.trim().replace(/\s+/g, " ") === options.prompt.trim().replace(/\s+/g, " ") ? "" : result.text;
    const inline = materializeInlineDataImages(rawText, options.artifacts, "assistant");
    const images = dedupeImages([...result.images, ...inline.images]);
    const durationMs = Math.max(1, Date.now() - started);
    const metrics: AssistantTurnMetrics = {
      ...(thread.model ? { model: thread.model } : {}),
      duration_ms: durationMs,
      ...(result.usage ? {
        input_tokens: result.usage.input_tokens, output_tokens: result.usage.output_tokens,
        ...(result.usage.cached_input_tokens !== undefined ? { cached_input_tokens: result.usage.cached_input_tokens } : {}),
      } : {}),
    };
    db.upsertThreadItemWithEvent(thread.id, options.turnKey, "assistant", {
      text: inline.text,
      images,
      completed: true,
      metrics,
    }, { worker_id: thread.worker_id });
    if (result.usage) {
      const prev = thread.usage;
      thread.usage = {
        input_tokens: (prev?.input_tokens ?? 0) + result.usage.input_tokens,
        output_tokens: (prev?.output_tokens ?? 0) + result.usage.output_tokens,
        cost_usd: (prev?.cost_usd ?? 0) + (result.usage.cost_usd ?? 0),
        ...(prev?.cached_input_tokens !== undefined || result.usage.cached_input_tokens !== undefined ? { cached_input_tokens: (prev?.cached_input_tokens ?? 0) + (result.usage.cached_input_tokens ?? 0) } : {}),
        ...(prev?.cache_write_input_tokens !== undefined || result.usage.cache_write_input_tokens !== undefined ? { cache_write_input_tokens: (prev?.cache_write_input_tokens ?? 0) + (result.usage.cache_write_input_tokens ?? 0) } : {}),
        ...(prev?.last_cache_hit_rate !== undefined ? { last_cache_hit_rate: prev.last_cache_hit_rate } : {}),
        ...(prev?.low_cache_streak !== undefined ? { low_cache_streak: prev.low_cache_streak } : {}),
        ...(prev?.context_tokens !== undefined ? { context_tokens: prev.context_tokens } : {}),
        ...(prev?.context_window !== undefined ? { context_window: prev.context_window } : {}),
        updated_at: new Date().toISOString(),
      };
    }
    thread.status = "IDLE";
    thread.error = undefined;
    thread.updated_at = new Date().toISOString();
    db.commit("thread", thread.id, thread, "thread.idle", { thread_id: thread.id, outcome: "done" }, { worker_id: thread.worker_id });
    options.log.info("thread.turn.completed", { thread_id: thread.id, outcome: "done", metrics });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const item = db.appendThreadItem(thread.id, "notice", { kind: "error", message });
    db.append("thread.item", { thread_id: thread.id, item }, { worker_id: thread.worker_id });
    thread.status = "ERROR";
    thread.error = message;
    thread.updated_at = new Date().toISOString();
    db.commit("thread", thread.id, thread, "thread.item", { thread_id: thread.id, item }, { worker_id: thread.worker_id });
    options.log.error("thread.image_turn.failed", { thread_id: thread.id, error: message });
  }
}

function dedupeImages(images: ImageAttachment[]): ImageAttachment[] {
  const seen = new Set<string>();
  return images.filter((image) => {
    if (seen.has(image.uri)) return false;
    seen.add(image.uri);
    return true;
  });
}

export interface GenerateMagpieImageOptions {
  baseUrl: string;
  model: string;
  prompt: string;
  apiKey?: string;
  headers?: Record<string, string>;
  sourceLabel?: string;
  inputImages?: ResolvedImageAttachment[];
  size?: string;
  aspectRatio?: string;
  outputFormat?: ImageOutputFormat;
  frameCount?: number;
  frameDurationMs?: number;
  nativeEndpoints?: string[];
  artifacts: ArtifactStore;
  producer?: string;
  signal?: AbortSignal;
}

export type GenerateImageOptions = GenerateMagpieImageOptions;

export interface GenerateMagpieImageResult {
  text: string;
  images: ImageAttachment[];
  usage?: Usage;
}

const ASPECT_RATIO_SIZES: Record<string, string> = {
  "1:1": "1024x1024",
  "16:9": "1536x1024",
  "9:16": "1024x1536",
  "3:2": "1536x1024",
  "2:3": "1024x1536",
  "4:3": "1344x1024",
  "3:4": "1024x1344",
};

export function resolveImageSize(size?: string, aspectRatio?: string): string | undefined {
  const explicit = size?.trim();
  if (explicit) return explicit;
  const ratio = aspectRatio?.trim();
  return ratio ? ASPECT_RATIO_SIZES[ratio] : undefined;
}

function buildImageApiUrl(baseUrl: string, path: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const root = /\/v\d+(?:alpha|beta)?$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
  return `${root}${path}`;
}

function buildRequestHeaders(options: GenerateMagpieImageOptions, isJson: boolean): Record<string, string> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (isJson) headers["content-type"] = "application/json";
  if (options.apiKey !== undefined) {
    if (options.apiKey.trim()) headers.authorization = `Bearer ${options.apiKey.trim()}`;
  } else if (!options.sourceLabel) {
    headers.authorization = "Bearer magpie-tomia";
  }
  return headers;
}

export function resolveImageEndpointOrder(input: { baseUrl: string; model: string; nativeEndpoints?: string[]; hasInputImages?: boolean }): Array<"images" | "chat"> {
  const key = `${input.baseUrl.replace(/\/+$/, "")}::${input.model}::${input.hasInputImages ? "edit" : "gen"}`;
  const cached = imageEndpointPreference.get(key);
  if (cached) return [cached, cached === "images" ? "chat" : "images"];
  const endpoints = input.nativeEndpoints ?? [];
  if (endpoints.some((ep) => ep.includes("/images/")) && !endpoints.some((ep) => ep.includes("/chat/completions"))) return ["images", "chat"];
  if (input.hasInputImages === true) {
    if (PURE_IMAGES_API_MODEL_RE.test(input.model) && !CHAT_IMAGE_MODEL_RE.test(input.model)) return ["images", "chat"];
    return ["chat", "images"];
  }
  if (CHAT_IMAGE_MODEL_RE.test(input.model)) return ["chat", "images"];
  if (PURE_IMAGES_API_MODEL_RE.test(input.model)) return ["images", "chat"];
  return ["chat", "images"];
}

export async function generateMagpieImage(options: GenerateMagpieImageOptions): Promise<GenerateMagpieImageResult> {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const producer = options.producer ?? "magpie-image";
  const timeoutSignal = AbortSignal.timeout(180_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  const cacheKey = `${baseUrl}::${options.model}::${options.inputImages?.length ? "edit" : "gen"}`;
  const tryOrder: Array<"images" | "chat"> = options.outputFormat === "gif"
    ? ["images"]
    : resolveImageEndpointOrder({ baseUrl, model: options.model, ...(options.nativeEndpoints ? { nativeEndpoints: options.nativeEndpoints } : {}), hasInputImages: Boolean(options.inputImages?.length) });
  let lastError: Error | undefined;
  for (const mode of tryOrder) {
    try {
      const result = mode === "chat"
        ? await callChatImageEndpoint(baseUrl, options, producer, signal)
        : await callImagesEndpoint(baseUrl, options, producer, signal);
      if (result.images.length > 0 || result.text.trim()) {
        imageEndpointPreference.set(cacheKey, mode);
        return result;
      }
      lastError = new Error(`模型 ${options.model} 未返回图片数据`);
    } catch (error) {
      if (options.signal?.aborted) throw new Error("图片生成已取消");
      const err = error instanceof Error ? error : new Error(String(error));
      lastError = err;
      if (!(err instanceof EndpointFallbackError)) throw err;
    }
  }
  throw lastError ?? new Error(`生图请求失败: ${options.model}`);
}

class EndpointFallbackError extends Error {}

async function callChatImageEndpoint(
  baseUrl: string,
  options: GenerateMagpieImageOptions,
  producer: string,
  signal: AbortSignal,
): Promise<GenerateMagpieImageResult> {
  const label = options.sourceLabel ?? "Magpie";
  const sizeHint = options.aspectRatio?.trim() || options.size?.trim();
  const promptText = sizeHint && !options.prompt.includes(sizeHint)
    ? `${options.prompt}\n(Preferred size/aspect ratio: ${sizeHint})`
    : options.prompt;
  const userContent = options.inputImages?.length
    ? [
      ...options.inputImages.map((img) => ({
        type: "image_url",
        image_url: { url: `data:${img.mime_type};base64,${readFileSync(img.local_path).toString("base64")}` },
      })),
      { type: "text", text: promptText },
    ]
    : promptText;
  const res = await fetch(buildImageApiUrl(baseUrl, "/chat/completions"), {
    method: "POST",
    headers: buildRequestHeaders(options, true),
    body: JSON.stringify({ model: options.model, messages: [{ role: "user", content: userContent }], stream: false }),
    signal,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    if ([400, 404, 405, 422, 501].includes(res.status)) {
      throw new EndpointFallbackError(`chat/completions HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    throw new Error(`${label} 生图请求失败 (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const json = await res.json() as Record<string, unknown>;
  return parseChatImageResponse(json, baseUrl, options.artifacts, producer, signal);
}

async function callImagesEndpoint(
  baseUrl: string,
  options: GenerateMagpieImageOptions,
  producer: string,
  signal: AbortSignal,
): Promise<GenerateMagpieImageResult> {
  const label = options.sourceLabel ?? "Magpie";
  const isGptImage = GPT_IMAGE_MODEL_RE.test(options.model);
  const resolvedSize = resolveImageSize(options.size, options.aspectRatio);
  let res: Response;
  if (options.inputImages?.length) {
    const form = new FormData();
    form.append("model", options.model);
    form.append("prompt", options.prompt);
    form.append("n", "1");
    if (!isGptImage) form.append("response_format", "b64_json");
    if (resolvedSize) form.append("size", resolvedSize);
    if (options.outputFormat) form.append("output_format", options.outputFormat);
    if (options.outputFormat === "gif") {
      if (options.frameCount !== undefined) form.append("frame_count", String(options.frameCount));
      if (options.frameDurationMs !== undefined) form.append("frame_duration_ms", String(options.frameDurationMs));
    }
    for (let idx = 0; idx < options.inputImages.length; idx++) {
      const img = options.inputImages[idx]!;
      const bytes = readFileSync(img.local_path);
      const fieldName = options.inputImages.length > 1 ? "image[]" : "image";
      form.append(fieldName, new Blob([bytes], { type: img.mime_type }), img.name ?? `input-${idx + 1}.png`);
    }
    res = await fetch(buildImageApiUrl(baseUrl, "/images/edits"), {
      method: "POST",
      headers: buildRequestHeaders(options, false),
      body: form,
      signal,
    });
  } else {
    const payload: Record<string, unknown> = {
      model: options.model,
      prompt: options.prompt,
      n: 1,
      ...(!isGptImage ? { response_format: "b64_json" } : {}),
      ...(resolvedSize ? { size: resolvedSize } : {}),
      ...(options.outputFormat ? { output_format: options.outputFormat } : {}),
      ...(options.outputFormat === "gif" && options.frameCount !== undefined ? { frame_count: options.frameCount } : {}),
      ...(options.outputFormat === "gif" && options.frameDurationMs !== undefined ? { frame_duration_ms: options.frameDurationMs } : {}),
    };
    res = await fetch(buildImageApiUrl(baseUrl, "/images/generations"), {
      method: "POST",
      headers: buildRequestHeaders(options, true),
      body: JSON.stringify(payload),
      signal,
    });
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    if (options.outputFormat !== "gif" && [400, 404, 405, 415, 422, 501].includes(res.status)) {
      throw new EndpointFallbackError(`images API HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    throw new Error(`${label} 生图请求失败 (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const json = await res.json() as { data?: Array<Record<string, unknown>> };
  const list = Array.isArray(json.data) ? json.data : [];
  const images: ImageAttachment[] = [];
  const captions: string[] = [];
  for (let idx = 0; idx < list.length; idx++) {
    const entry = list[idx];
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.revised_prompt === "string" && entry.revised_prompt.trim()) captions.push(entry.revised_prompt.trim());
    const name = `generated-${idx + 1}.png`;
    const att = await ingestImageEntry(entry, baseUrl, options.artifacts, producer, name, signal);
    if (att) images.push(att);
  }
  return { text: captions.join("\n\n"), images };
}

async function parseChatImageResponse(
  json: Record<string, unknown>,
  baseUrl: string,
  artifacts: ArtifactStore,
  producer: string,
  signal: AbortSignal,
): Promise<GenerateMagpieImageResult> {
  const images: ImageAttachment[] = [];
  const seen = new Set<string>();
  const pushImage = (att: ImageAttachment | undefined) => {
    if (!att || seen.has(att.uri)) return;
    seen.add(att.uri);
    images.push(att);
  };
  const textParts: string[] = [];
  const choices = Array.isArray(json.choices) ? json.choices : [];
  const message = (choices[0] as Record<string, unknown> | undefined)?.message as Record<string, unknown> | undefined;

  if (Array.isArray(message?.images)) {
    for (let idx = 0; idx < message.images.length; idx++) {
      const entry = message.images[idx];
      if (!entry || typeof entry !== "object") continue;
      pushImage(await ingestImageEntry(entry as Record<string, unknown>, baseUrl, artifacts, producer, `generated-${idx + 1}.png`, signal));
    }
  }

  const content = message?.content;
  if (Array.isArray(content)) {
    for (let idx = 0; idx < content.length; idx++) {
      const part = content[idx];
      if (!part || typeof part !== "object") continue;
      const obj = part as Record<string, unknown>;
      if (obj.type === "text" && typeof obj.text === "string" && obj.text.trim()) {
        textParts.push(obj.text);
      } else if (obj.type === "image_url" || obj.type === "image" || obj.type === "output_image") {
        pushImage(await ingestImageEntry(obj, baseUrl, artifacts, producer, `generated-${idx + 1}.png`, signal));
      }
    }
  } else if (typeof content === "string" && content.trim()) {
    textParts.push(content);
  }

  let text = textParts.join("\n\n");
  if (text.includes("data:image/")) {
    text = text.replace(DATA_IMAGE_MD_RE, (full, alt: string, _uri: string, b64: string) => {
      const att = storeBase64Image(b64, undefined, artifacts, producer, safeName(alt));
      if (!att) return full;
      pushImage(att);
      return "";
    });
    text = text.replace(BARE_DATA_IMAGE_RE, (full, b64: string) => {
      const att = storeBase64Image(b64, undefined, artifacts, producer, "generated.png");
      if (!att) return full;
      pushImage(att);
      return "";
    });
  }

  const urlMatches = [...text.matchAll(MD_URL_IMAGE_RE)];
  for (const match of urlMatches) {
    const alt = match[1] ?? "";
    const url = match[2] ?? "";
    const bytes = await fetchSafeImageUrl(url, baseUrl, signal);
    if (!bytes) continue;
    try {
      const att = artifacts.putImage(bytes, producer, resolveImageFilename(safeName(alt), bytes));
      pushImage(att);
      text = text.replace(match[0], "");
    } catch { /* unsupported image format */ }
  }

  const rawUsage = json.usage as Record<string, unknown> | undefined;
  const usage: Usage | undefined = rawUsage && (typeof rawUsage.prompt_tokens === "number" || typeof rawUsage.completion_tokens === "number")
    ? {
      input_tokens: Number(rawUsage.prompt_tokens ?? 0),
      output_tokens: Number(rawUsage.completion_tokens ?? 0),
      cost_usd: 0,
    }
    : undefined;

  return { text: text.trim(), images, ...(usage ? { usage } : {}) };
}

async function ingestImageEntry(
  entry: Record<string, unknown>,
  baseUrl: string,
  artifacts: ArtifactStore,
  producer: string,
  name: string,
  signal: AbortSignal,
): Promise<ImageAttachment | undefined> {
  if (typeof entry.b64_json === "string" && entry.b64_json) {
    return storeBase64Image(entry.b64_json, undefined, artifacts, producer, name);
  }
  if (typeof entry.data === "string" && entry.data) {
    return storeBase64Image(entry.data, typeof entry.mime_type === "string" ? entry.mime_type : undefined, artifacts, producer, name);
  }
  const nestedUrl = typeof (entry.image_url as Record<string, unknown> | undefined)?.url === "string"
    ? String((entry.image_url as Record<string, unknown>).url)
    : typeof entry.url === "string" ? entry.url : undefined;
  if (!nestedUrl) return undefined;
  if (nestedUrl.startsWith("data:image/")) {
    return storeBase64Image(nestedUrl, undefined, artifacts, producer, name);
  }
  const bytes = await fetchSafeImageUrl(nestedUrl, baseUrl, signal);
  if (!bytes) return undefined;
  try {
    return artifacts.putImage(bytes, producer, resolveImageFilename(name, bytes));
  } catch {
    return undefined;
  }
}

export function isAllowedImageFetchUrl(rawUrl: string, allowedOrigin?: string): boolean {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { return false; }
  if (parsed.username || parsed.password) return false;
  if (allowedOrigin && parsed.origin === allowedOrigin) return parsed.protocol === "http:" || parsed.protocol === "https:";
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (isIP(host)) return !isPrivateIp(host);
  return true;
}

function isPrivateIp(ip: string): boolean {
  if (ip === "::1" || ip === "::" || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80")) return true;
  if (ip.startsWith("::ffff:")) return isPrivateIp(ip.slice(7));
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

async function fetchSafeImageUrl(rawUrl: string, baseUrl: string, signal: AbortSignal): Promise<Buffer | undefined> {
  const allowedOrigin = new URL(baseUrl).origin;
  let resolvedUrl = rawUrl.trim();
  if (resolvedUrl.startsWith("/")) {
    try { resolvedUrl = new URL(resolvedUrl, `${allowedOrigin}/`).toString(); } catch { return undefined; }
  }
  if (!isAllowedImageFetchUrl(resolvedUrl, allowedOrigin)) return undefined;
  try {
    const res = await fetch(resolvedUrl, { signal, redirect: "error" });
    if (!res.ok) return undefined;
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > MAX_IMAGE_BYTES) return undefined;
    const reader = res.body?.getReader();
    if (!reader) return undefined;
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c)));
  } catch {
    return undefined;
  }
}

function safeName(alt: string): string {
  const clean = alt.trim().replace(/[^A-Za-z0-9._\u4e00-\u9fff-]/g, "-").slice(0, 60);
  return clean ? `${clean}.png` : "generated.png";
}

function resolveImageFilename(name: string | undefined, bytes: Buffer): string | undefined {
  if (!name) return undefined;
  const mime = detectImageMime(bytes);
  if (!mime) return name;
  const ext = mimeExtension(mime);
  const stripped = name.replace(/\.(?:png|jpe?g|webp|gif)$/i, "");
  return `${stripped || "generated"}.${ext}`;
}
