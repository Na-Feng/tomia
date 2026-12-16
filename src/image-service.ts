import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { detectImageMime, MAX_IMAGE_BYTES, type ArtifactStore } from "./artifacts.js";
import type { Database } from "./db.js";
import { generateMagpieImage, IMAGE_OUTPUT_FORMATS, isKnownImageModelId, type ImageOutputFormat } from "./image-gen.js";
import { errorMessage, type Logger } from "./log.js";
import { isWithinDirectory, relativeWithinDirectory } from "./platform.js";
import { isProtected, redact } from "./policy.js";
import type { ProviderStore } from "./providers.js";
import type {
  CustomModelConfig,
  CustomProviderRecord,
  DiscoveredModel,
  ImageAttachment,
  ImageMimeType,
  PolicySpec,
  ResolvedImageAttachment,
  WorkerRecord,
} from "./types.js";
import { isForbiddenWorkspacePath } from "./workspace.js";

export interface ImageToolModelInfo {
  source: "magpie" | "custom";
  provider_id: string;
  provider_name: string;
  model_id: string;
  label: string;
  capabilities: Array<"image.generate" | "image.edit">;
  is_default?: boolean;
}

export interface ImageGenerateToolInput {
  prompt: string;
  model?: string;
  provider_id?: string;
  size?: string;
  aspect_ratio?: string;
  mode?: "generate" | "edit";
  input_images?: string[];
  output_format?: ImageOutputFormat;
  frame_count?: number;
  frame_duration_ms?: number;
  save_path?: string;
}

export interface ImageGenerateToolResult {
  model: string;
  provider_id: string;
  provider_name: string;
  source: "magpie" | "custom";
  mode: "generate" | "edit";
  images: Array<{
    uri: string;
    url: string;
    markdown: string;
    mime_type: ImageMimeType;
    size: number;
    name?: string;
  }>;
  text?: string;
  saved_path?: string;
  note: string;
}

export interface ImageGenerationToolHandlers {
  listModels: () => Promise<{ default_model?: { source: "magpie" | "custom"; provider_id: string; model_id: string }; models: ImageToolModelInfo[] }>;
  generate: (input: ImageGenerateToolInput, signal?: AbortSignal) => Promise<ImageGenerateToolResult>;
}

export interface MagpieImageSource {
  baseUrl: string;
  models: DiscoveredModel[];
}

export interface ImageToolServiceOptions {
  db: Database;
  artifacts: ArtifactStore;
  providers: ProviderStore;
  log: Logger;
  getPolicy: () => PolicySpec;
  getWorker: (workerId: string) => WorkerRecord | undefined;
  resolveMagpie: () => MagpieImageSource | undefined;
  refreshMagpie?: () => Promise<MagpieImageSource | undefined>;
  resolveRecentImages?: (workerId: string) => ResolvedImageAttachment[];
  onStarted?: (workerId: string) => void;
  onFinished?: (workerId: string) => void;
  onGeneratedImages?: (workerId: string, images: ImageAttachment[]) => void;
}

interface ResolvedTarget {
  source: "magpie" | "custom";
  providerId: string;
  providerName: string;
  model: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  nativeEndpoints?: string[];
}

const MAX_INPUT_IMAGES = 4;

export function isCustomImageModel(model: CustomModelConfig): boolean {
  if (!model.enabled) return false;
  if (model.outputs_image === true) return true;
  if (model.outputs_image === false) return false;
  return isKnownImageModelId(model.id);
}

export class ImageToolService {
  private readonly inFlight = new Map<string, Promise<ImageGenerateToolResult>>();

  constructor(private readonly options: ImageToolServiceOptions) {}

  handlersFor(workerId: string): ImageGenerationToolHandlers {
    return {
      listModels: () => this.listModels(),
      generate: (input, signal) => this.generate(workerId, input, signal),
    };
  }

  async listModels(): Promise<{ default_model?: { source: "magpie" | "custom"; provider_id: string; model_id: string }; models: ImageToolModelInfo[] }> {
    const entries = await this.collectCatalog();
    const preferred = this.options.providers.getEngineSettings().default_image_model;
    let defaultIdx = -1;
    if (preferred) {
      defaultIdx = entries.findIndex((item) => item.info.source === preferred.source
        && item.info.model_id === preferred.model
        && (!preferred.provider_id || item.info.provider_id === preferred.provider_id));
    }
    if (defaultIdx < 0 && entries.length > 0) defaultIdx = 0;
    const models = entries.map((item, idx) => idx === defaultIdx ? { ...item.info, is_default: true } : item.info);
    const chosen = defaultIdx >= 0 ? models[defaultIdx] : undefined;
    return {
      ...(chosen ? { default_model: { source: chosen.source, provider_id: chosen.provider_id, model_id: chosen.model_id } } : {}),
      models,
    };
  }

  async generate(workerId: string, rawInput: ImageGenerateToolInput, signal?: AbortSignal): Promise<ImageGenerateToolResult> {
    const prompt = rawInput.prompt?.trim();
    if (!prompt) throw new Error("生图提示词 prompt 不能为空");
    const outputOptions = validateOutputOptions(rawInput);
    const worker = this.options.getWorker(workerId);
    const validatedSave = rawInput.save_path?.trim()
      ? this.validateSaveTarget(worker, rawInput.save_path.trim())
      : undefined;

    const target = await this.resolveTarget(rawInput.model?.trim(), rawInput.provider_id?.trim());
    const inputImages = this.resolveInputImages(workerId, worker, rawInput);
    const mode: "generate" | "edit" = rawInput.mode ?? (inputImages.length > 0 ? "edit" : "generate");
    const dedupeKey = [
      workerId, target.source, target.providerId, target.model, mode,
      prompt, rawInput.size?.trim() ?? "", rawInput.aspect_ratio?.trim() ?? "",
      outputOptions.outputFormat ?? "", outputOptions.frameCount ?? "", outputOptions.frameDurationMs ?? "",
      validatedSave?.relative ?? "", inputImages.map((img) => img.sha256).join(","),
    ].join("::");
    const existing = this.inFlight.get(dedupeKey);
    if (existing) {
      this.options.log.info("image.tool.deduped", { worker_id: workerId, model: target.model, provider_id: target.providerId });
      return existing;
    }

    const task = this.executeGenerate(workerId, target, mode, prompt, inputImages, rawInput, outputOptions, validatedSave, signal);
    this.inFlight.set(dedupeKey, task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(dedupeKey);
    }
  }

  private async executeGenerate(
    workerId: string,
    target: ResolvedTarget,
    mode: "generate" | "edit",
    prompt: string,
    inputImages: ResolvedImageAttachment[],
    rawInput: ImageGenerateToolInput,
    outputOptions: { outputFormat?: ImageOutputFormat; frameCount?: number; frameDurationMs?: number },
    validatedSave: { absolute: string; relative: string } | undefined,
    signal?: AbortSignal,
  ): Promise<ImageGenerateToolResult> {
    const started = Date.now();
    this.options.onStarted?.(workerId);
    this.options.log.info("image.tool.started", {
      worker_id: workerId, source: target.source, provider_id: target.providerId,
      model: target.model, mode, input_images: inputImages.length,
      ...(outputOptions.outputFormat ? { output_format: outputOptions.outputFormat } : {}),
    });
    try {
      const result = await generateMagpieImage({
        baseUrl: target.baseUrl,
        model: target.model,
        prompt,
        ...(target.apiKey !== undefined ? { apiKey: target.apiKey } : {}),
        ...(target.headers ? { headers: target.headers } : {}),
        sourceLabel: target.providerName,
        ...(rawInput.size?.trim() ? { size: rawInput.size.trim() } : {}),
        ...(rawInput.aspect_ratio?.trim() ? { aspectRatio: rawInput.aspect_ratio.trim() } : {}),
        ...(outputOptions.outputFormat ? { outputFormat: outputOptions.outputFormat } : {}),
        ...(outputOptions.frameCount !== undefined ? { frameCount: outputOptions.frameCount } : {}),
        ...(outputOptions.frameDurationMs !== undefined ? { frameDurationMs: outputOptions.frameDurationMs } : {}),
        ...(inputImages.length ? { inputImages } : {}),
        ...(target.nativeEndpoints?.length ? { nativeEndpoints: target.nativeEndpoints } : {}),
        artifacts: this.options.artifacts,
        producer: `image-tool-${workerId}`,
        ...(signal ? { signal } : {}),
      });
      if (result.images.length === 0) {
        throw new Error(result.text.trim() ? `模型 ${target.model} 未返回图片：${result.text.trim().slice(0, 200)}` : `模型 ${target.model} 未返回图片数据`);
      }
      this.options.onGeneratedImages?.(workerId, result.images);

      let savedPath: string | undefined;
      if (validatedSave) {
        mkdirSync(dirname(validatedSave.absolute), { recursive: true });
        writeFileSync(validatedSave.absolute, this.options.artifacts.readBinary(result.images[0]!.uri).bytes);
        savedPath = validatedSave.relative;
      }

      const images = result.images.map((image, idx) => {
        const url = `/api/artifact/raw?uri=${encodeURIComponent(image.uri)}`;
        const alt = image.name ?? `generated-${idx + 1}`;
        return {
          uri: image.uri,
          url,
          markdown: `![${alt}](${url})`,
          mime_type: image.mime_type,
          size: image.size,
          ...(image.name ? { name: image.name } : {}),
        };
      });

      this.options.log.info("image.tool.completed", {
        worker_id: workerId, source: target.source, provider_id: target.providerId,
        model: target.model, mode, image_count: images.length, duration_ms: Date.now() - started,
        ...(savedPath ? { saved_path: savedPath } : {}),
      });
      return {
        model: target.model,
        provider_id: target.providerId,
        provider_name: target.providerName,
        source: target.source,
        mode,
        images,
        ...(result.text.trim() ? { text: result.text.trim() } : {}),
        ...(savedPath ? { saved_path: savedPath } : {}),
        note: "图片已存入受管媒体库并在对话中展示；如需在回复正文引用，请直接使用上述 markdown 链接，切勿编造其他 URL。",
      };
    } catch (error) {
      const safeError = redact(errorMessage(error));
      this.options.log.error("image.tool.failed", {
        worker_id: workerId, source: target.source, provider_id: target.providerId,
        model: target.model, mode, duration_ms: Date.now() - started, error: safeError,
      });
      throw new Error(safeError);
    } finally {
      this.options.onFinished?.(workerId);
    }
  }

  private async collectCatalog(): Promise<Array<{ info: ImageToolModelInfo; target: ResolvedTarget }>> {
    const out: Array<{ info: ImageToolModelInfo; target: ResolvedTarget }> = [];
    const providers = this.options.providers.listSafe();
    for (const provider of providers) {
      if (!provider.enabled || provider.protocol === "anthropic-messages") continue;
      for (const model of provider.models) {
        if (!isCustomImageModel(model)) continue;
        out.push({
          info: {
            source: "custom",
            provider_id: provider.id,
            provider_name: provider.name,
            model_id: model.id,
            label: model.label ?? model.id,
            capabilities: ["image.generate", "image.edit"],
          },
          target: this.customTarget(provider, model.id),
        });
      }
    }

    let magpie = this.options.resolveMagpie();
    if ((!magpie || magpie.models.length === 0) && this.options.refreshMagpie) {
      magpie = await this.options.refreshMagpie().catch(() => magpie);
    }
    if (magpie) {
      for (const model of magpie.models) {
        if (!model.outputs_image && !isKnownImageModelId(model.id)) continue;
        out.push({
          info: {
            source: "magpie",
            provider_id: "magpie",
            provider_name: model.provider_label ? `Magpie · ${model.provider_label}` : "Magpie",
            model_id: model.id,
            label: model.label || model.id,
            capabilities: ["image.generate", "image.edit"],
          },
          target: {
            source: "magpie",
            providerId: "magpie",
            providerName: "Magpie",
            model: model.id,
            baseUrl: magpie.baseUrl,
            apiKey: "magpie-tomia",
            ...(model.native_endpoints?.length ? { nativeEndpoints: model.native_endpoints } : {}),
          },
        });
      }
    }
    return out;
  }

  private async resolveTarget(requestedModel?: string, requestedProviderId?: string): Promise<ResolvedTarget> {
    const catalog = await this.collectCatalog();

    if (requestedProviderId) {
      if (requestedProviderId === "magpie") {
        const match = requestedModel
          ? catalog.find((entry) => entry.info.source === "magpie" && entry.info.model_id === requestedModel)
          : catalog.find((entry) => entry.info.source === "magpie");
        if (match) return match.target;
        const magpie = this.options.resolveMagpie();
        if (magpie && requestedModel) {
          return { source: "magpie", providerId: "magpie", providerName: "Magpie", model: requestedModel, baseUrl: magpie.baseUrl, apiKey: "magpie-tomia" };
        }
        throw new Error("Magpie 生图渠道不可用或未找到对应生图模型");
      }
      const provider = this.options.providers.getRecord(requestedProviderId);
      if (!provider || !provider.enabled) throw new Error(`供应商不可用或未启用: ${requestedProviderId}`);
      if (provider.protocol === "anthropic-messages") throw new Error(`供应商「${provider.name}」仅配置了 Anthropic 协议，不支持生图接口`);
      if (requestedModel) return this.customTarget(provider, requestedModel);
      const firstModel = catalog.find((entry) => entry.info.source === "custom" && entry.info.provider_id === provider.id);
      if (firstModel) return firstModel.target;
      throw new Error(`供应商「${provider.name}」下未找到声明为支持生图的模型，请在设置中勾选「支持生图」或显式传入 model`);
    }

    if (requestedModel) {
      const exact = catalog.find((entry) => entry.info.model_id === requestedModel);
      if (exact) return exact.target;
      const byLabel = catalog.find((entry) => entry.info.label.toLowerCase() === requestedModel.toLowerCase());
      if (byLabel) return byLabel.target;
      const magpie = this.options.resolveMagpie();
      if (magpie) {
        return { source: "magpie", providerId: "magpie", providerName: "Magpie", model: requestedModel, baseUrl: magpie.baseUrl, apiKey: "magpie-tomia" };
      }
      throw new Error(`未找到生图模型「${requestedModel}」，请先调用 list_image_models 查看可用生图模型`);
    }

    const preferred = this.options.providers.getEngineSettings().default_image_model;
    if (preferred) {
      const match = catalog.find((entry) => entry.info.source === preferred.source
        && entry.info.model_id === preferred.model
        && (!preferred.provider_id || entry.info.provider_id === preferred.provider_id));
      if (match) return match.target;
    }
    if (catalog.length > 0) return catalog[0]!.target;
    throw new Error("未找到可用的生图模型。请在「设置 -> 供应商」中为模型勾选「支持生图」，或启动本机 Magpie 网关。");
  }

  private customTarget(provider: CustomProviderRecord, modelId: string): ResolvedTarget {
    const secret = this.options.providers.getSecret(provider.id) ?? "";
    return {
      source: "custom",
      providerId: provider.id,
      providerName: provider.name,
      model: modelId,
      baseUrl: provider.base_url,
      apiKey: secret,
      ...(provider.headers ? { headers: provider.headers } : {}),
    };
  }

  private resolveInputImages(workerId: string, worker: WorkerRecord | undefined, input: ImageGenerateToolInput): ResolvedImageAttachment[] {
    const refs = (input.input_images ?? []).map((item) => item.trim()).filter(Boolean);
    const wantsLatest = input.mode === "edit" && refs.length === 0;
    const requested = wantsLatest ? ["latest"] : refs;
    if (requested.length === 0) return [];
    if (requested.length > MAX_INPUT_IMAGES) throw new Error(`参考图数量不能超过 ${MAX_INPUT_IMAGES} 张`);

    const resolved: ResolvedImageAttachment[] = [];
    const seen = new Set<string>();
    const push = (att: ResolvedImageAttachment) => {
      if (seen.has(att.uri) || resolved.length >= MAX_INPUT_IMAGES) return;
      seen.add(att.uri);
      resolved.push(att);
    };

    for (const ref of requested) {
      if (ref.toLowerCase() === "latest") {
        const recent = this.options.resolveRecentImages?.(workerId) ?? [];
        if (recent.length === 0) throw new Error("当前会话未找到可编辑的参考图，请先上传或生成图片");
        for (const item of recent.slice(0, MAX_INPUT_IMAGES)) push(item);
        continue;
      }
      if (ref.startsWith("artifact://")) {
        const artifact = this.options.db.artifact(ref);
        if (!artifact || !artifact.type.startsWith("image/")) throw new Error(`无效的图片制品地址: ${ref}`);
        push({
          uri: artifact.uri,
          sha256: artifact.sha256,
          mime_type: artifact.type as ImageMimeType,
          size: artifact.size,
          local_path: this.options.artifacts.pathFor(artifact.uri),
        });
        continue;
      }
      if (!worker?.worktree) throw new Error(`无法解析本地参考图路径（当前会话未绑定工作区）: ${ref}`);
      const abs = resolve(worker.worktree, ref);
      if (!isWithinDirectory(worker.worktree, abs)) throw new Error(`参考图路径越界，禁止访问工作区外文件: ${ref}`);
      const forbidden = isForbiddenWorkspacePath(abs);
      if (forbidden) throw new Error(forbidden);
      const bytes = readFileSync(abs);
      if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) throw new Error(`参考图大小超出限制: ${ref}`);
      const mime = detectImageMime(bytes);
      if (!mime) throw new Error(`不支持的参考图格式: ${ref}`);
      const stored = this.options.artifacts.putImage(bytes, `image-ref-${workerId}`, ref.split(/[\\/]/).at(-1));
      push({ ...stored, local_path: this.options.artifacts.pathFor(stored.uri) });
    }
    return resolved;
  }

  private validateSaveTarget(worker: WorkerRecord | undefined, savePath: string): { absolute: string; relative: string } {
    if (!worker?.worktree) throw new Error("当前会话未绑定工作区，无法保存图片到工作区");
    if (worker.read_only) throw new Error("只读模式下禁止写入工作区图片");
    const absolute = resolve(worker.worktree, savePath);
    if (!isWithinDirectory(worker.worktree, absolute)) throw new Error("save_path 必须位于当前工作区内");
    const forbidden = isForbiddenWorkspacePath(absolute);
    if (forbidden) throw new Error(forbidden);
    const relative = relativeWithinDirectory(worker.worktree, absolute);
    if (relative && isProtected(relative, this.options.getPolicy())) throw new Error(`受保护路径禁止写入: ${relative}`);
    return { absolute, relative: relative || savePath };
  }
}

function validateOutputOptions(input: ImageGenerateToolInput): { outputFormat?: ImageOutputFormat; frameCount?: number; frameDurationMs?: number } {
  const rawFormat = input.output_format?.trim().toLowerCase();
  const outputFormat = rawFormat
    ? (IMAGE_OUTPUT_FORMATS.includes(rawFormat as ImageOutputFormat) ? rawFormat as ImageOutputFormat : undefined)
    : undefined;
  if (rawFormat && !outputFormat) {
    throw new Error(`不支持的输出格式 output_format: ${input.output_format}（可选: ${IMAGE_OUTPUT_FORMATS.join(", ")}）`);
  }
  if ((input.frame_count !== undefined || input.frame_duration_ms !== undefined) && outputFormat !== "gif") {
    throw new Error("frame_count 和 frame_duration_ms 仅在 output_format 为 \"gif\" 时支持");
  }
  if (input.frame_count !== undefined && (!Number.isInteger(input.frame_count) || input.frame_count < 2 || input.frame_count > 16)) {
    throw new Error("frame_count 必须为 2 到 16 之间的整数");
  }
  if (input.frame_duration_ms !== undefined && (!Number.isInteger(input.frame_duration_ms) || input.frame_duration_ms < 20 || input.frame_duration_ms > 2000)) {
    throw new Error("frame_duration_ms 必须为 20 到 2000 之间的整数");
  }
  return {
    ...(outputFormat ? { outputFormat } : {}),
    ...(input.frame_count !== undefined ? { frameCount: input.frame_count } : {}),
    ...(input.frame_duration_ms !== undefined ? { frameDurationMs: input.frame_duration_ms } : {}),
  };
}
