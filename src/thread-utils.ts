import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename } from "node:path";
import { collabOverridesSchema } from "./collab-schemas.js";
import type { Database } from "./db.js";
import { isGitRepository } from "./git.js";
import type { RuntimePaths } from "./paths.js";
import { isEphemeralWorkspacePath, isForbiddenWorkspacePath, isRuntimeWorkspacePath, validateWorkspaceDirectory } from "./workspace.js";
import type { ApprovalManager } from "./approvals.js";
import type { ArtifactStore } from "./artifacts.js";
import { buildFusionLeadSystemPrompt, IMAGE_GENERATION_GUIDANCE, RICH_MARKDOWN_OUTPUT_GUIDANCE } from "./fusion-prompts.js";
import { isKnownImageModelId, isMagpieImageModel, materializeInlineDataImages } from "./image-gen.js";
import { isCustomImageModel } from "./image-service.js";
import type { Logger } from "./log.js";
import { buildRoutedSessionSpec } from "./session-routing.js";
import { computeCacheHitRate, nextLowCacheStreak, shouldAlertLowCache, shouldWarnHighContext, resolveUpstreamKey, UPSTREAM_SWITCH_COMPACT_TOKENS } from "./usage-metrics.js";
import { buildRateLimitInfoFromEvent, buildRetryInfoFromEvent, buildThreadModelKey, countTrailingModelErrors, type TurnPhasePayload } from "./turn-status.js";
import type {
  AssistantTurnMetrics, BoundWorkspace, CollabOverrides, ContextAttachment, DiscoverySnapshot, DiscoveredModel, EnvironmentSpec, FusionConfig, FusionDelegationInput,
  FusionDelegationResult, FusionOverrides, ImageGenerationToolHandlers, QueuedMessageSummary, ResolvedImageAttachment, SessionHandle, EngineAdapter, EngineName,
  ImageAttachment, ProjectConfig, ProviderSource, SessionSpec, ThreadInteractionMode, ThreadItemRecord, ThreadPermissionMode, ThreadRecord, ThreadUsage, Usage, WorkerRecord,
} from "./types.js";
import type { ProviderStore } from "./providers.js";

export { IMAGE_GENERATION_GUIDANCE, RICH_MARKDOWN_OUTPUT_GUIDANCE };

export interface PendingMessage {
  id: string;
  text: string;
  images?: ResolvedImageAttachment[];
  attachments?: ContextAttachment[];
  assistants?: string[];
  created_at: string;
}

export interface ThreadManagerOptions {
  paths: RuntimePaths;
  hasDefaultProject?: boolean;
  db: Database;
  log: Logger;
  config: ProjectConfig;
  adapters: Map<string, EngineAdapter>;
  artifacts: ArtifactStore;
  approvals: ApprovalManager;
  onDelta?: (payload: { thread_id: string; delta: string }) => void;
  onThinkingDelta?: (payload: { thread_id: string; delta: string; started_at: number }) => void;
  onToolOutput?: (payload: { thread_id: string; item_key: string; delta: string }) => void;
  onPhase?: (payload: TurnPhasePayload) => void;
  onSuggestion?: (payload: { thread_id: string; suggestion: string | null }) => void;
  onWorkspaceChanged?: (threadId: string) => void;
  providers?: ProviderStore;
  resolveWorkerThread?: (workerId: string) => string | undefined;
  getDiscovery?: () => DiscoverySnapshot | undefined;
  getInteractiveMcp?: (workerId: string) => { mcpUrl: string; mcpToken: string } | undefined;
  getImageTools?: (workerId: string) => ImageGenerationToolHandlers | undefined;
  validateAssistantDispatch?: (thread: ThreadRecord, assistantIds: string[]) => void;
  runAssistantTurn?: (thread: ThreadRecord, assistantIds: string[], text: string, images?: ResolvedImageAttachment[], attachments?: ContextAttachment[]) => { dispatchId: string; done: Promise<void> };
  takeAssistantRelay?: (threadId: string) => string | undefined;
  onAssistantThreadArchived?: (threadId: string) => void;
  onAssistantInterrupt?: (threadId: string) => Promise<{ interrupted: string[] }>;
  onAssistantPermissionChanged?: (threadId: string, mode: ThreadRecord["permission_mode"]) => void;
  isAssistantBusy?: (threadId: string) => boolean;
  getAssistantRoster?: () => string | undefined;
  buildAssistantDirective?: (assistantIds: string[]) => string;
  resolveFusionConfig?: (thread: ThreadRecord) => FusionConfig;
  onSidekickRun?: (threadId: string, input: FusionDelegationInput) => Promise<FusionDelegationResult>;
  onFusionInterrupt?: (threadId: string) => Promise<void>;
  onFusionResetSidekick?: (threadId: string, clearRef: boolean) => Promise<void>;
  idleSuspendMs?: number;
  onFusionPermissionChanged?: (threadId: string, mode: ThreadPermissionMode) => void;
}

export interface ActiveThread {
  handle: SessionHandle;
  adapter: EngineAdapter;
  running: boolean;
  turnKey: string;
  text: string;
  openTools: Map<string, string[]>;
  openToolsById: Map<string, { name: string; key: string }>;
  toolCounter: number;
  segmentIndex: number;
  segmentText: string;
  flushedSegments: string[];
  lastAssistantKey?: string;
  lastAssistantText?: string;
  toolStartTimes: Map<string, number>;
  thinkingIndex: number;
  thinkingText: string;
  thinkingStartedAt?: number;
  toolOutputBuffers: Map<string, string>;
  startedAt: number;
  firstDeltaAt?: number;
  pausedMs: number;
  pauseStartedAt?: number;
  pendingApprovals: number;
  deltaChars: number;
  images: ImageAttachment[];
  lastUserImages?: ResolvedImageAttachment[];
  turnUsage?: Usage;
  skipLowCacheOnce?: boolean;
  highContextHinted?: boolean;
  lowCacheAlerted?: boolean;
  pendingModeReminder?: "code" | "plan";
  suppressCompactNotice?: number;
  retryCount?: number;
  inRetry?: boolean;
  lastActivityAt: number;
  beforeTreeOid?: string;
  queue: PendingMessage[];
}

export const DEFAULT_IDLE_SUSPEND_MS = 20 * 60 * 1000;

export function prependModeReminder(text: string, mode?: "code" | "plan"): string {
  if (mode === "plan") return `[Mode: PLAN — READ-ONLY: Explore and produce a concrete implementation plan. Do NOT modify files or run mutating commands.]\n\n${text}`;
  if (mode === "code") return `[Mode: CODE — Read-only PLAN mode has ended. Full write and command execution access is now enabled. You may modify files, switch git branches, and run commands as requested.]\n\n${text}`;
  return text;
}

export function acknowledgeModeReminder(db: Database, threadId: string, active: ActiveThread, mode?: "code" | "plan"): void {
  if (!mode || active.pendingModeReminder !== mode) return;
  active.pendingModeReminder = undefined;
  const thread = db.get<ThreadRecord>("thread", threadId);
  if (!thread || thread.pending_mode_reminder !== mode) return;
  thread.pending_mode_reminder = undefined;
  db.commit("thread", threadId, thread, "thread.updated", { thread_id: threadId }, { worker_id: thread.worker_id });
}

export function queueSummaries(queue: Array<{ id: string; text: string; created_at: string; images?: ImageAttachment[] }>): QueuedMessageSummary[] {
  return queue.map((item) => ({ id: item.id, text: item.text, image_count: item.images?.length ?? 0, created_at: item.created_at }));
}

function stripLocalPath(image: ImageAttachment): ImageAttachment {
  const copy: Partial<ResolvedImageAttachment> = { ...image };
  delete copy.local_path;
  return copy as ImageAttachment;
}

export function persistThreadQueue(db: Database, threadId: string, queue: PendingMessage[]): void {
  db.replaceThreadQueue(threadId, queue.map((item) => ({
    id: item.id,
    text: item.text,
    ...(item.images?.length ? { images: item.images.map(stripLocalPath) } : {}),
    ...(item.attachments?.length ? { attachments: item.attachments } : {}),
    ...(item.assistants?.length ? { assistants: item.assistants } : {}),
    created_at: item.created_at,
  })));
}

export function loadPersistedThreadQueue(db: Database, artifacts: ArtifactStore, log: Logger, threadId: string): PendingMessage[] {
  const loaded: PendingMessage[] = [];
  for (const item of db.listThreadQueue(threadId)) {
    const images: ResolvedImageAttachment[] = [];
    for (const image of item.images ?? []) {
      try {
        images.push({ ...image, local_path: artifacts.pathFor(image.uri) });
      } catch (error) {
        log.warn("thread.queue.image_missing", { thread_id: threadId, uri: image.uri, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (!item.text && item.images?.length && images.length === 0) continue;
    loaded.push({
      id: item.id, text: item.text, created_at: item.created_at,
      ...(images.length ? { images } : {}),
      ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      ...(item.assistants?.length ? { assistants: item.assistants } : {}),
    });
  }
  return loaded;
}

export function normalizeCollabOverrides(input?: CollabOverrides): CollabOverrides | undefined {
  if (input === undefined) return undefined;
  const parsed = collabOverridesSchema.parse(input) as CollabOverrides;
  if (Object.keys(parsed.roles ?? {}).length === 0 && parsed.max_delivery_rounds === undefined && parsed.max_task_review_rounds === undefined && parsed.confirm_plan === undefined) return undefined;
  return parsed;
}

export function previewJson(value: unknown): string {
  if (value === undefined || value === null) return "";
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return raw.length > 2000 ? `${raw.slice(0, 2000)}…` : raw;
}
export function netTimestamp(active: ActiveThread, now = Date.now()): number {
  return now - active.pausedMs - (active.pauseStartedAt === undefined ? 0 : now - active.pauseStartedAt);
}

export function removeOpenToolKey(active: ActiveThread, name: string, key: string): void {
  const list = active.openTools.get(name);
  if (!list) return;
  const index = list.indexOf(key);
  if (index >= 0) list.splice(index, 1);
  if (list.length === 0) active.openTools.delete(name);
}

export function buildTurnMetrics(thread: ThreadRecord, active: ActiveThread): AssistantTurnMetrics {
  const end = netTimestamp(active);
  const durationMs = Math.max(1, Math.round(end - active.startedAt));
  const ttftMs = active.firstDeltaAt === undefined ? undefined : Math.max(0, Math.round(active.firstDeltaAt - active.startedAt));
  const generationMs = active.firstDeltaAt === undefined ? durationMs : Math.max(1, end - active.firstDeltaAt);
  const realOutput = active.turnUsage?.output_tokens ?? 0;
  const estimatedOutput = Math.round(Math.max(active.deltaChars, active.text.length) / 4);
  const outputTokens = realOutput > 0 ? realOutput : estimatedOutput;
  const inputTokens = active.turnUsage?.input_tokens ?? 0;
  return {
    ...(thread.model ? { model: thread.model } : {}),
    duration_ms: durationMs,
    ...(ttftMs === undefined ? {} : { ttft_ms: ttftMs }),
    ...(inputTokens > 0 ? { input_tokens: inputTokens } : {}),
    ...(active.turnUsage?.cached_input_tokens !== undefined ? { cached_input_tokens: active.turnUsage.cached_input_tokens } : {}),
    ...(active.turnUsage && computeCacheHitRate(active.turnUsage) !== undefined ? { cache_hit_rate: computeCacheHitRate(active.turnUsage) } : {}),
    ...(outputTokens > 0 ? {
      output_tokens: outputTokens,
      tokens_per_sec: Math.round((outputTokens / (generationMs / 1000)) * 10) / 10,
      ...(realOutput > 0 ? {} : { estimated_rate: true }),
    } : {}),
    ...(active.turnUsage?.cost_usd !== undefined ? { cost_usd: active.turnUsage.cost_usd } : {}),
  };
}


export function applyThreadUsageReport(thread: ThreadRecord, active: ActiveThread, usage: Usage, skipColdTurn = false): void {
  const shouldSkipColdTurn = skipColdTurn || active.skipLowCacheOnce === true;
  active.skipLowCacheOnce = false;
  active.turnUsage = {
    input_tokens: (active.turnUsage?.input_tokens ?? 0) + usage.input_tokens,
    output_tokens: (active.turnUsage?.output_tokens ?? 0) + usage.output_tokens,
    ...(active.turnUsage?.cached_input_tokens !== undefined || usage.cached_input_tokens !== undefined ? { cached_input_tokens: (active.turnUsage?.cached_input_tokens ?? 0) + (usage.cached_input_tokens ?? 0) } : {}),
    ...(active.turnUsage?.cache_write_input_tokens !== undefined || usage.cache_write_input_tokens !== undefined ? { cache_write_input_tokens: (active.turnUsage?.cache_write_input_tokens ?? 0) + (usage.cache_write_input_tokens ?? 0) } : {}),
    cost_usd: (active.turnUsage?.cost_usd ?? 0) + (usage.cost_usd ?? 0),
  };
  const prev = thread.usage;
  const contextTokens = usage.context_tokens ?? prev?.context_tokens;
  const contextWindow = usage.context_window ?? prev?.context_window;
  const hitRate = computeCacheHitRate(usage);
  thread.usage = {
    input_tokens: (prev?.input_tokens ?? 0) + usage.input_tokens,
    output_tokens: (prev?.output_tokens ?? 0) + usage.output_tokens,
    cost_usd: (prev?.cost_usd ?? 0) + (usage.cost_usd ?? 0),
    ...(prev?.cached_input_tokens !== undefined || usage.cached_input_tokens !== undefined ? { cached_input_tokens: (prev?.cached_input_tokens ?? 0) + (usage.cached_input_tokens ?? 0) } : {}),
    ...(prev?.cache_write_input_tokens !== undefined || usage.cache_write_input_tokens !== undefined ? { cache_write_input_tokens: (prev?.cache_write_input_tokens ?? 0) + (usage.cache_write_input_tokens ?? 0) } : {}),
    ...(hitRate !== undefined ? { last_cache_hit_rate: hitRate, low_cache_streak: nextLowCacheStreak({ prevStreak: prev?.low_cache_streak, contextTokens, hitRate, skipColdTurn: shouldSkipColdTurn }) } : {
      ...(prev?.last_cache_hit_rate !== undefined ? { last_cache_hit_rate: prev.last_cache_hit_rate } : {}),
      ...(prev?.low_cache_streak !== undefined ? { low_cache_streak: prev.low_cache_streak } : {}),
    }),
    ...(contextTokens !== undefined ? { context_tokens: contextTokens } : {}),
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    updated_at: new Date().toISOString(),
  };
}

export function usageAfterConfigureReset(usage: ThreadUsage, sessionReset: boolean, contextWindow?: number): ThreadUsage {
  if (!sessionReset) return { ...usage, context_window: contextWindow ?? usage.context_window };
  return {
    input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cost_usd: usage.cost_usd,
    ...(usage.cached_input_tokens !== undefined ? { cached_input_tokens: usage.cached_input_tokens } : {}),
    ...(usage.cache_write_input_tokens !== undefined ? { cache_write_input_tokens: usage.cache_write_input_tokens } : {}),
    ...(usage.last_cache_hit_rate !== undefined ? { last_cache_hit_rate: usage.last_cache_hit_rate } : {}),
    low_cache_streak: 0,
    updated_at: usage.updated_at,
  };
}

export function flushThinkingSegment(db: Database, threadId: string, active: ActiveThread, workerId: string, overrideText?: string, overrideDurationMs?: number): void {
  const text = active.thinkingText.trim() ? active.thinkingText : (overrideText ?? "");
  if (!text.trim()) return;
  const durationMs = overrideDurationMs ?? (active.thinkingStartedAt ? Math.max(0, Date.now() - active.thinkingStartedAt) : 0);
  db.upsertThreadItemWithEvent(threadId, `${active.turnKey}:think:${active.thinkingIndex++}`, "thinking", { text, duration_ms: Math.round(durationMs), completed: true }, { worker_id: workerId });
  active.thinkingText = "";
  active.thinkingStartedAt = undefined;
}

export function flushAssistantSegment(db: Database, artifacts: ArtifactStore, threadId: string, active: ActiveThread, workerId: string): void {
  if (!active.segmentText.trim()) return;
  const materialized = materializeInlineDataImages(active.segmentText, artifacts, "assistant");
  for (const image of materialized.images) if (!active.images.some((item) => item.uri === image.uri)) active.images.push(image);
  const text = materialized.text;
  const key = `${active.turnKey}:seg:${active.segmentIndex++}`;
  db.upsertThreadItemWithEvent(threadId, key, "assistant", { text, completed: false, segment: true }, { worker_id: workerId });
  active.flushedSegments.push(text);
  active.lastAssistantKey = key;
  active.lastAssistantText = text;
  active.segmentText = "";
}

export function closeRemainingTools(db: Database, threadId: string, active: ActiveThread, finalStatus: "done" | "interrupted"): void {
  const keys = new Set<string>();
  const names = new Map<string, string>();
  for (const [name, list] of active.openTools) {
    for (const key of list) {
      keys.add(key);
      names.set(key, name);
    }
  }
  if (keys.size > 0) {
    const thread = db.get<ThreadRecord>("thread", threadId);
    if (thread) {
      const items = db.listThreadItems(threadId);
      for (const key of keys) {
        const existing = items.find((row) => row.item_key === key);
        const name = typeof existing?.data.name === "string" ? existing.data.name : names.get(key) ?? "tool";
        const started = active.toolStartTimes.get(key);
        active.toolStartTimes.delete(key);
        const duration = started === undefined ? {} : { duration_ms: Math.max(0, Date.now() - started) };
        db.upsertThreadItemWithEvent(threadId, key, "tool", {
          ...(existing?.data ?? { name, summary: name }),
          ...duration,
          name, status: finalStatus,
        }, { worker_id: thread.worker_id });
      }
    }
  }
  active.openTools.clear();
  active.openToolsById.clear();
  active.toolStartTimes.clear();
  active.thinkingIndex = 0;
  active.thinkingText = "";
  active.thinkingStartedAt = undefined;
  active.toolOutputBuffers.clear();
}

export function normalizeThreadRecord(thread: ThreadRecord, projectRoot: string): ThreadRecord {
  const standalone = thread.workspace_mode === "none";
  return {
    ...thread,
    ...(standalone ? { project_root: undefined } : { project_root: thread.project_root || thread.cwd || projectRoot }),
    provider_source: thread.provider_source ?? "native",
    interaction_mode: thread.interaction_mode ?? "code",
    permission_mode: thread.permission_mode ?? "ask",
    is_git: standalone ? false : (thread.is_git ?? Boolean(thread.base_commit)),
  };
}

export function materializeFinalAssistantText(text: string, active: ActiveThread, artifacts: ArtifactStore): string {
  const materialized = materializeInlineDataImages(text, artifacts, "assistant");
  for (const image of materialized.images) if (!active.images.some((item) => item.uri === image.uri)) active.images.push(image);
  return materialized.text;
}

export function emitContextGovernanceHints(db: Database, thread: ThreadRecord, active: ActiveThread): void {
  const usage = thread.usage;
  if (shouldWarnHighContext(usage) && !active.highContextHinted) {
    active.highContextHinted = true;
    const ratio = (usage!.context_tokens ?? 0) / (usage!.context_window || 1);
    db.upsertThreadItemWithEvent(thread.id, "notice:high_context_hint", "notice", { kind: "context_hint", message: `当前上下文已达 ${Math.round(ratio * 100)}%（约 ${Math.round((usage!.context_tokens ?? 0) / 1000)}K / ${Math.round((usage!.context_window ?? 0) / 1000)}K），建议在合适节点执行 /compact 原生压缩或 /handoff 交接新会话` }, { worker_id: thread.worker_id });
  }
  if ((usage?.low_cache_streak ?? 0) === 0) active.lowCacheAlerted = false;
  if (shouldAlertLowCache(usage) && !active.lowCacheAlerted) {
    active.lowCacheAlerted = true;
    db.upsertThreadItemWithEvent(thread.id, "notice:low_cache_warn", "notice", { kind: "cache_warn", message: "检测到连续多轮缓存未命中，可能当前上游不支持前缀缓存或上下文已漂移，建议切换支持缓存的渠道或执行 /compact" }, { worker_id: thread.worker_id });
  }
}

export function resetActiveTurnState(active: ActiveThread, turnKey: string): void {
  active.running = true;
  active.turnKey = turnKey;
  active.text = "";
  active.openTools.clear();
  active.openToolsById.clear();
  active.toolCounter = 0;
  active.segmentIndex = 0;
  active.segmentText = "";
  active.flushedSegments = [];
  active.lastAssistantKey = undefined;
  active.lastAssistantText = undefined;
  active.toolStartTimes.clear();
  active.thinkingIndex = 0;
  active.thinkingText = "";
  active.thinkingStartedAt = undefined;
  active.toolOutputBuffers.clear();
  active.startedAt = Date.now();
  active.firstDeltaAt = undefined;
  active.pausedMs = 0;
  active.pauseStartedAt = undefined;
  active.pendingApprovals = 0;
  active.deltaChars = 0;
  active.turnUsage = undefined;
  active.images = [];
  active.retryCount = 0;
  active.inRetry = false;
}

export function buildErrorNoticePayload(
  db: Database,
  thread: ThreadRecord,
  kind: string,
  message: string,
  retryAttempts = 0,
): Record<string, unknown> {
  const modelKey = buildThreadModelKey(thread);
  const consecutiveErrors = countTrailingModelErrors(db.listThreadItems(thread.id), modelKey) + 1;
  return {
    kind: "error",
    message: `${kind}: ${message}`,
    error_kind: kind,
    engine: thread.engine,
    ...(thread.model ? { model: thread.model } : {}),
    model_key: modelKey,
    ...(retryAttempts > 0 ? { retry_attempts: retryAttempts } : {}),
    consecutive_errors: consecutiveErrors,
  };
}

export function handleTransientEngineEvent(
  options: Pick<ThreadManagerOptions, "log" | "onPhase">,
  thread: ThreadRecord,
  active: ActiveThread,
  event: Extract<import("./types.js").EngineEvent, { type: "turn.retrying" | "rate_limited" | "diagnostic" }>,
): void {
  if (event.type === "turn.retrying") {
    active.retryCount = Math.max((active.retryCount ?? 0) + 1, event.attempt ?? 0);
    active.inRetry = true;
    const retry = buildRetryInfoFromEvent(event);
    options.log.warn("thread.turn.retrying", { thread_id: thread.id, engine: thread.engine, model: thread.model, ...retry });
    options.onPhase?.({ thread_id: thread.id, phase: "retrying", retry });
    return;
  }
  if (event.type === "rate_limited") {
    active.inRetry = true;
    const retry = buildRateLimitInfoFromEvent(event);
    options.log.warn("thread.rate_limited", { thread_id: thread.id, engine: thread.engine, model: thread.model, ...retry });
    options.onPhase?.({ thread_id: thread.id, phase: "rate_limited", retry });
    return;
  }
  options.log.write(event.level, "thread.diagnostic", { thread_id: thread.id, engine: thread.engine, message: event.message });
}


export interface ThreadConfigureInput {
  engine: EngineName;
  provider_source?: ProviderSource;
  provider_id?: string;
  magpie_base_url?: string;
  model?: string;
  effort?: string;
  interaction_mode?: ThreadInteractionMode;
  permission_mode?: ThreadPermissionMode;
  collab_overrides?: CollabOverrides;
  fusion_overrides?: FusionOverrides;
}

export interface ThreadConfigureTarget {
  engine: EngineName;
  provider_source: ProviderSource;
  provider_id?: string;
  magpie_base_url?: string;
  model?: string;
  effort?: string;
  interaction_mode: ThreadInteractionMode;
  permission_mode: ThreadPermissionMode;
}

export function resolveConfigureTarget(thread: ThreadRecord, input: ThreadConfigureInput, nextMode: ThreadInteractionMode, nextFusionConfig?: FusionConfig): ThreadConfigureTarget {
  const nextSource: ProviderSource = nextFusionConfig?.lead.provider_source ?? (input.provider_source === "magpie" || input.provider_source === "custom" ? input.provider_source : "native");
  return {
    engine: nextFusionConfig?.lead.engine ?? input.engine,
    provider_source: nextSource,
    provider_id: nextFusionConfig ? nextFusionConfig.lead.provider_id : (input.provider_id || undefined),
    magpie_base_url: nextSource === "magpie" ? (nextFusionConfig ? nextFusionConfig.lead.magpie_base_url : (input.magpie_base_url || thread.magpie_base_url)) : undefined,
    model: nextFusionConfig ? nextFusionConfig.lead.model : (input.model?.trim() || undefined),
    effort: nextFusionConfig ? nextFusionConfig.lead.effort : (input.effort?.trim() || undefined),
    interaction_mode: nextMode,
    permission_mode: input.permission_mode === "auto" || input.permission_mode === "ask" ? input.permission_mode : (thread.permission_mode ?? "ask"),
  };
}

export function configureCoreSame(thread: ThreadRecord, target: ThreadConfigureTarget): boolean {
  return target.engine === thread.engine && target.provider_source === (thread.provider_source ?? "native") &&
    target.provider_id === thread.provider_id && target.magpie_base_url === thread.magpie_base_url &&
    target.model === thread.model && target.effort === thread.effort && target.interaction_mode === (thread.interaction_mode ?? "code");
}

function isCustomProviderImageTarget(providerId: string | undefined, modelId: string | undefined, providers?: ProviderStore): boolean {
  if (!providerId || !modelId) return false;
  const provider = providers?.getRecord(providerId);
  if (!provider || !provider.enabled || provider.protocol === "anthropic-messages") return false;
  const model = provider.models.find((item) => item.id === modelId);
  return model ? isCustomImageModel(model) : isKnownImageModelId(modelId);
}

export function analyzeConfigureSession(thread: ThreadRecord, target: ThreadConfigureTarget, magpieModels: DiscoveredModel[], providers?: ProviderStore) {
  const prevEngine = thread.engine;
  const prevSource = thread.provider_source ?? "native";
  const nextDiscovered = magpieModels.find((model) => model.id === target.model);
  const prevDiscovered = magpieModels.find((model) => model.id === thread.model);
  const nextIsImage = (target.provider_source === "magpie" && isMagpieImageModel(target.model, nextDiscovered))
    || (target.provider_source === "custom" && isCustomProviderImageTarget(target.provider_id, target.model, providers));
  const prevIsImage = (prevSource === "magpie" && isMagpieImageModel(thread.model, prevDiscovered))
    || (prevSource === "custom" && isCustomProviderImageTarget(thread.provider_id, thread.model, providers));
  const crossSession = target.engine !== prevEngine || target.provider_source !== prevSource;
  const preserveImageRef = nextIsImage || (prevIsImage && target.engine === prevEngine && Boolean(thread.engine_session_ref));
  const prevUpstream = resolveUpstreamKey({ engine: prevEngine, providerSource: prevSource, ...(thread.provider_id ? { providerId: thread.provider_id } : {}), ...(thread.model ? { model: thread.model } : {}), ...(prevDiscovered ? { discoveredModel: prevDiscovered } : {}) });
  const nextUpstream = resolveUpstreamKey({ engine: target.engine, providerSource: target.provider_source, ...(target.provider_id ? { providerId: target.provider_id } : {}), ...(target.model ? { model: target.model } : {}), ...(nextDiscovered ? { discoveredModel: nextDiscovered } : {}) });
  const prevContextTokens = thread.usage?.context_tokens ?? 0;
  const crossUpstreamCompact = !nextIsImage && !prevIsImage && !crossSession && target.provider_source === "magpie" && prevUpstream !== nextUpstream && prevContextTokens >= UPSTREAM_SWITCH_COMPACT_TOKENS;
  const sessionReset = (crossSession && !preserveImageRef) || crossUpstreamCompact;
  return { nextDiscovered, prevDiscovered, nextIsImage, prevIsImage, crossSession, preserveImageRef, prevContextTokens, crossUpstreamCompact, sessionReset, prevUpstream, nextUpstream };
}

export function applyConfigureTarget(db: Database, thread: ThreadRecord, target: ThreadConfigureTarget, input: {
  overridesProvided: boolean; nextOverrides?: CollabOverrides; fusionOverridesProvided: boolean; nextFusionOverrides?: FusionOverrides;
}): void {
  thread.engine = target.engine;
  thread.provider_source = target.provider_source;
  thread.provider_id = target.provider_id;
  thread.magpie_base_url = target.magpie_base_url;
  thread.model = target.model;
  thread.effort = target.effort;
  thread.interaction_mode = target.interaction_mode;
  thread.permission_mode = target.permission_mode;
  if (input.overridesProvided) thread.collab_overrides = input.nextOverrides;
  if (input.fusionOverridesProvided) thread.fusion_overrides = input.nextFusionOverrides;
  const worker = db.get<WorkerRecord>("worker", thread.worker_id);
  if (worker) {
    worker.role = thread.interaction_mode === "fusion" ? "fusion:lead" : "interactive";
    worker.engine = thread.engine;
    worker.model = thread.model;
    worker.read_only = thread.workspace_mode === "none" || (thread.interaction_mode ?? "code") === "plan";
    worker.permission_mode = thread.permission_mode ?? "ask";
    db.put("worker", worker.id, worker);
  }
}

export function upsertConfigureNotice(db: Database, threadId: string, message: string): ThreadItemRecord {
  const items = db.listThreadItems(threadId);
  const last = items.at(-1);
  return last?.kind === "notice" && last.data.kind === "switched" && last.item_key
    ? db.upsertThreadItem(threadId, last.item_key, "notice", { kind: "switched", message })
    : db.upsertThreadItem(threadId, `notice:switched:${Date.now()}-${randomUUID().slice(0, 6)}`, "notice", { kind: "switched", message });
}

export function formatConfigureNotice(thread: ThreadRecord): string {
  const source = thread.provider_source ?? "native";
  const label = [
    thread.engine,
    source === "magpie" ? `Magpie(${thread.model ?? thread.provider_id ?? "default"})` : source === "custom" ? `自定义(${thread.model ?? thread.provider_id ?? "default"})` : (thread.model ?? "原生默认"),
    thread.effort ?? "",
  ].filter(Boolean).join(" · ");
  const modeLabel = (thread.interaction_mode ?? "code") === "plan" ? " · 规划模式" : (thread.interaction_mode ?? "code") === "collab" ? " · Ensemble 模式" : (thread.interaction_mode ?? "code") === "fusion" ? " · Tandem 模式" : "";
  return `已切换模型配置：${label}${modeLabel}`;
}

export function buildInteractiveSessionSpec(thread: ThreadRecord, deps: {
  worker?: WorkerRecord;
  runtime: string;
  projectRoot: string;
  environment: EnvironmentSpec;
  providers?: ProviderStore;
  mcp?: { mcpUrl: string; mcpToken: string };
  imageTools?: ImageGenerationToolHandlers;
  fusionConfig?: FusionConfig;
  discoveredModel?: DiscoveredModel;
  onSidekickRun?: (input: FusionDelegationInput) => Promise<FusionDelegationResult>;
  assistantRoster?: string;
}): SessionSpec {
  const isFusion = (thread.interaction_mode ?? "code") === "fusion" && Boolean(deps.fusionConfig);
  const lead = deps.fusionConfig?.lead;
  const engine = isFusion && lead ? lead.engine : thread.engine;
  const providerSource = (isFusion && lead ? lead.provider_source : (thread.provider_source ?? "native")) as ProviderSource;
  const providerId = isFusion && lead ? lead.provider_id : thread.provider_id;
  const magpieBaseUrl = isFusion && lead ? lead.magpie_base_url : thread.magpie_base_url;
  const model = isFusion && lead ? lead.model : thread.model;
  const effort = isFusion && lead ? lead.effort : thread.effort;
  const standalone = thread.workspace_mode === "none";
  const systemPrompt = isFusion && deps.fusionConfig
    ? buildFusionLeadSystemPrompt(thread.cwd, deps.fusionConfig.sidekick_tier, deps.fusionConfig.lead.instructions, deps.assistantRoster)
    : standalone
      ? `You are a helpful standalone AI assistant in a workspace-free chat session with no local project repository bound. Answer the user directly without assuming access to local project files.\n\n${IMAGE_GENERATION_GUIDANCE}\n\n${RICH_MARKDOWN_OUTPUT_GUIDANCE}`
      : `You are an interactive coding assistant working inside ${thread.cwd}. Follow the active mode instructions (CODE or read-only PLAN) provided in user messages. In read-only PLAN mode, explore and output a concrete plan without modifying files or running mutating commands.\n\n${IMAGE_GENERATION_GUIDANCE}\n\n${RICH_MARKDOWN_OUTPUT_GUIDANCE}`;
  const routed = buildRoutedSessionSpec({
    runtime: deps.runtime, projectRoot: deps.projectRoot, cwd: thread.cwd, taskId: thread.id,
    sessionId: thread.worker_id, workerId: thread.worker_id, role: isFusion ? "fusion:lead" : "interactive", engine,
    providerSource,
    ...(providerId ? { providerId } : {}),
    ...(magpieBaseUrl ? { magpieBaseUrl } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    access: standalone || (thread.interaction_mode ?? "code") === "plan" ? "read_only" : "write", sandbox: "L1",
    systemPrompt,
    ...(thread.engine_session_ref ? { engineSessionRef: thread.engine_session_ref } : {}),
    environment: deps.environment,
    ...(deps.worker ? { worker: deps.worker } : {}),
    ...(deps.providers ? { providers: deps.providers } : {}),
    ...(deps.discoveredModel ? { discoveredModel: deps.discoveredModel } : {}),
  });
  return {
    ...routed.spec,
    ...(deps.mcp ? { mcpUrl: deps.mcp.mcpUrl, mcpToken: deps.mcp.mcpToken } : {}),
    ...(deps.imageTools ? { imageTools: deps.imageTools } : {}),
    ...(isFusion && deps.fusionConfig ? { mcpToolTimeoutSec: deps.fusionConfig.max_delegation_minutes * 60 + 30 } : {}),
    ...(isFusion && deps.onSidekickRun ? { onSidekickRun: deps.onSidekickRun } : {}),
  };
}

export function buildHotUpdatePatch(
  thread: ThreadRecord,
  target: ThreadConfigureTarget,
): { canHotUpdate: boolean; patch: { model?: string; effort?: string; access?: "write" | "read_only" } } {
  const prevMode = thread.interaction_mode ?? "code";
  const nextMode = target.interaction_mode;
  const providerChanged = target.provider_id !== thread.provider_id || target.magpie_base_url !== thread.magpie_base_url;
  const modelChanged = target.model !== thread.model || providerChanged;
  const effortChanged = target.effort !== thread.effort;
  const prevAccess: "write" | "read_only" = thread.workspace_mode === "none" || prevMode === "plan" ? "read_only" : "write";
  const nextAccess: "write" | "read_only" = thread.workspace_mode === "none" || nextMode === "plan" ? "read_only" : "write";
  const accessChanged = nextAccess !== prevAccess;
  if (providerChanged || (modelChanged && target.model === undefined) || (effortChanged && target.effort === undefined)) {
    return { canHotUpdate: false, patch: {} };
  }
  return {
    canHotUpdate: true,
    patch: {
      ...(modelChanged && target.model !== undefined ? { model: target.model } : {}),
      ...(effortChanged && target.effort !== undefined ? { effort: target.effort } : {}),
      ...(accessChanged ? { access: nextAccess } : {}),
    },
  };
}

export function resolveNextModeReminder(input: {
  prevMode: ThreadInteractionMode;
  nextMode: ThreadInteractionMode;
  current?: "code" | "plan";
  hasPriorContext: boolean;
}): "code" | "plan" | undefined {
  if (input.prevMode === input.nextMode) return input.current;
  if (input.nextMode === "plan") return "plan";
  if (input.nextMode === "collab") return undefined;
  if (input.prevMode === "plan") return input.hasPriorContext ? "code" : undefined;
  return undefined;
}

export async function tryHotUpdateActiveSession(input: {
  active?: { handle: SessionHandle; adapter: EngineAdapter; pendingModeReminder?: "code" | "plan" };
  sessionReset: boolean; nextIsImage: boolean; prevIsImage: boolean; sameUpstream: boolean;
  canHotUpdate?: boolean;
  prevMode: string; nextMode: string; patch: { model?: string; effort?: string; access?: "write" | "read_only" };
  nextModeReminder?: "code" | "plan";
}): Promise<boolean> {
  const active = input.active;
  if (!active || input.canHotUpdate === false || input.sessionReset || input.nextIsImage || input.prevIsImage || !input.sameUpstream) return false;
  if (["fusion", "collab"].includes(input.prevMode) || ["fusion", "collab"].includes(input.nextMode)) return false;
  if (typeof active.adapter.updateConfig !== "function") return false;
  const updated = await active.adapter.updateConfig(active.handle, input.patch);
  if (updated && (input.nextModeReminder !== undefined || input.prevMode !== input.nextMode)) {
    active.pendingModeReminder = input.nextModeReminder;
  }
  return updated;
}

export function safeDefaultProjectPath(paths: RuntimePaths, hasDefaultProject: boolean): string | undefined {
  if (!hasDefaultProject) return undefined;
  try { return validateWorkspaceDirectory(paths.project, undefined, paths.runtime); } catch { return undefined; }
}

export function resolveThreadProjectRoot(requestedRoot: string | undefined, paths: RuntimePaths, hasDefaultProject: boolean): string {
  const trimmed = requestedRoot?.trim();
  if (trimmed) return validateWorkspaceDirectory(trimmed, undefined, paths.runtime);
  if (hasDefaultProject) return validateWorkspaceDirectory(paths.project, undefined, paths.runtime);
  throw new Error("请先选择工作目录，或切换为自由对话");
}

export async function listRecentWorkspaces(db: Database, paths: RuntimePaths, hasDefaultProject: boolean): Promise<BoundWorkspace[]> {
  const saved = db.list<BoundWorkspace>("workspace");
  const defaultProject = safeDefaultProjectPath(paths, hasDefaultProject);
  const valid: BoundWorkspace[] = [];
  for (const item of saved) {
    let ok = false;
    let real = item.path;
    try {
      if (existsSync(item.path) && statSync(item.path).isDirectory()) {
        real = realpathSync(item.path);
        ok = true;
      }
    } catch { ok = false; }
    const isDefault = Boolean(defaultProject && (item.path === defaultProject || real === defaultProject || item.path === paths.project));
    const blocked = !ok || Boolean(isForbiddenWorkspacePath(real)) || isRuntimeWorkspacePath(real, paths.runtime) || (!isDefault && isEphemeralWorkspacePath(real));
    if (blocked) {
      db.delete("workspace", item.path);
      continue;
    }
    valid.push(item);
  }
  if (defaultProject && !valid.some((item) => item.path === defaultProject || item.path === paths.project)) {
    valid.push({
      path: paths.project,
      name: basename(paths.project) || paths.project,
      is_git: await isGitRepository(defaultProject),
      last_used_at: new Date(0).toISOString(),
    });
  }
  return valid.sort((a, b) => b.last_used_at.localeCompare(a.last_used_at));
}
