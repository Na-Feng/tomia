import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Type } from "typebox";
import {
  DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession, createEditTool, createMcpExtension, createReadTool, createWriteTool, defineTool,
  type AgentSession, type ContextUsage,
} from "@earendil-works/pi-coding-agent";
import type { EngineAdapter, EngineEvent, FusionDelegationInput, SessionHandle, SessionSpec, TurnInput, TurnReceipt, TurnReport, Usage } from "../types.js";
import { toPiMcpConfig } from "../external-mcp.js";
import { isForbiddenWorkspacePath } from "../workspace.js";
import { isWithinDirectory } from "../platform.js";
import { AsyncQueue } from "./util.js";
import { buildPiAskUserResult, normalizePiAskUser } from "./question-shared.js";
import { createPiBashTool } from "./pi-shell.js";

export interface PiState {
  spec: SessionSpec;
  session?: AgentSession;
  modelRuntime?: ModelRuntime;
  events: AsyncQueue<EngineEvent>;
  text: string;
  report?: TurnReport;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
  approvals: Map<string, (decision: unknown) => void>;
  lastAssistantStopReason?: string;
  lastAssistantError?: string;
  closing?: boolean;
  turnSettled?: boolean;
}

type RecordValue = Record<string, unknown>;
export type PiTotals = { input: number; output: number; cacheRead: number; cacheWrite?: number; cost?: number };

export class PiAdapter implements EngineAdapter {
  readonly engine = "pi" as const;
  private readonly states = new Map<string, PiState>();

  private readonly readArtifact: (uri: string, options: { offset?: number; limit?: number; grep?: string }) => string | Promise<string>;

  constructor(readArtifact?: (uri: string, options: { offset?: number; limit?: number; grep?: string }) => string | Promise<string>) {
    this.readArtifact = readArtifact ?? (() => { throw new Error("Artifact reader unavailable"); });
  }

  async capabilities(): Promise<Record<string, unknown>> {
    return { resume: true, interrupt: true, steer: "native", permissionCallback: true, compactionEvent: true, structuredOutput: false, nativeSandbox: false, imageInput: true, usageReporting: "cost", tested_version: "1.6.0" };
  }

  async open(spec: SessionSpec): Promise<SessionHandle> {
    if (spec.sandbox === "L2" || spec.sandbox === "L3") throw new Error(`Pi runs in-process; sandbox ${spec.sandbox} is not enforceable`);
    this.states.set(spec.sessionId, { spec, events: new AsyncQueue<EngineEvent>(), text: "", approvals: new Map(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } });
    return { sessionId: spec.sessionId, ...(spec.engineSessionRef ? { engineSessionRef: spec.engineSessionRef } : {}) };
  }

  async sendTurn(handle: SessionHandle, input: TurnInput): Promise<TurnReceipt> {
    const state = this.require(handle);
    if (!state.session) await this.start(state);
    const session = state.session;
    if (!session) throw new Error("Pi session did not start");
    if (input.images?.length) assertPiImageSupport(session, state.spec.model);
    state.text = "";
    state.report = undefined;
    state.turnSettled = false;
    state.events.push({ type: "turn.started", turnId: input.messageId });
    const images = buildPiImages(input);
    if (session.isStreaming) {
      const content = images.length ? [{ type: "text" as const, text: input.text }, ...images] : input.text;
      await session.sendUserMessage(content, { deliverAs: "followUp", expandPromptTemplates: false });
    } else {
      void session.prompt(input.text, { expandPromptTemplates: false, ...(images.length ? { images } : {}) })
        .catch((error) => {
          if (state.closing || state.turnSettled) return;
          state.turnSettled = true;
          state.events.push({ type: "turn.failed", kind: "engine_error", message: error instanceof Error ? error.message : String(error) });
        });
    }
    return { accepted: true, delivery: "native" };
  }

  async steer(handle: SessionHandle, text: string): Promise<TurnReceipt> {
    const session = this.require(handle).session;
    if (!session) return { accepted: false, delivery: "queued", reason: "NO_ACTIVE_TURN" };
    await session.sendUserMessage(text, { deliverAs: "steer", expandPromptTemplates: false });
    return { accepted: true, delivery: "native" };
  }

  async interrupt(handle: SessionHandle): Promise<void> {
    await this.require(handle).session?.abort();
  }

  async respond(handle: SessionHandle, requestId: string, decision: unknown): Promise<void> {
    const state = this.require(handle);
    const resolveDecision = state.approvals.get(requestId);
    if (!resolveDecision) throw new Error(`Approval not found: ${requestId}`);
    state.approvals.delete(requestId);
    resolveDecision(decision);
  }

  async suspend(handle: SessionHandle): Promise<void> {
    const state = this.require(handle);
    state.closing = true;
    drainPiApprovals(state, "Pi session suspended");
    state.session?.dispose();
    state.session = undefined;
    state.modelRuntime = undefined;
    state.events.close();
  }

  async resume(ref: string, spec: SessionSpec): Promise<SessionHandle> {
    const state: PiState = { spec: { ...spec, engineSessionRef: ref }, events: new AsyncQueue<EngineEvent>(), text: "", approvals: new Map(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } };
    this.states.set(spec.sessionId, state);
    return { sessionId: spec.sessionId, engineSessionRef: ref };
  }

  async updateConfig(handle: SessionHandle, patch: { model?: string; effort?: string; access?: "write" | "read_only" }): Promise<boolean> {
    const state = this.require(handle);
    if (patch.access !== undefined && patch.access !== state.spec.access && state.spec.externalMcpServers?.length) return false;
    if (patch.model !== undefined && patch.model !== state.spec.model) {
      if (!state.session) {
        state.spec.model = patch.model;
      } else if (!state.modelRuntime || typeof state.session.setModel !== "function") {
        return false;
      } else {
        try {
          const nextModel = parseModel(state.modelRuntime, patch.model);
          await state.session.setModel(nextModel);
          state.spec.model = patch.model;
        } catch {
          return false;
        }
      }
    }
    if (patch.effort !== undefined && patch.effort !== state.spec.effort) {
      state.spec.effort = patch.effort;
      state.session?.setThinkingLevel(patch.effort as "low" | "medium" | "high" | "xhigh" | "max");
    }
    if (patch.access !== undefined && patch.access !== state.spec.access) {
      state.spec.access = patch.access;
      const imageToolNames = state.spec.imageTools ? ["list_image_models", "generate_image"] : [];
      const mcpToolNames = (state.session?.getAllTools?.() ?? []).map((tool) => tool.name).filter((name) => name.startsWith("mcp__"));
      state.session?.setActiveToolsByName(patch.access === "read_only"
        ? ["read", "grep", "find", "ls", "artifact_get", "ask_user", "update_plan", ...imageToolNames]
        : ["read", "bash", "edit", "write", "grep", "find", "ls", "artifact_get", "ask_user", "update_plan", ...imageToolNames, ...mcpToolNames]);
    }
    return true;
  }

  async compact(handle: SessionHandle, options?: { focus?: string }): Promise<{ summary?: string; native: true }> {
    const state = this.require(handle);
    if (!state.session) await this.start(state);
    if (!state.session) throw new Error("Pi session is not open");
    const result = await state.session.compact(options?.focus) as { summary?: string } | undefined;
    return { ...(result?.summary?.trim() ? { summary: result.summary.trim() } : {}), native: true };
  }

  async close(handle: SessionHandle): Promise<void> {
    const state = this.states.get(handle.sessionId);
    if (!state) return;
    state.closing = true;
    drainPiApprovals(state, "Pi session closed");
    state.session?.dispose();
    state.modelRuntime = undefined;
    state.events.close();
    this.states.delete(handle.sessionId);
  }

  async *events(handle: SessionHandle): AsyncIterable<EngineEvent> {
    yield* this.require(handle).events;
  }

  private async start(state: PiState): Promise<void> {
    const agentDir = state.spec.env.TOMIA_AGENT_DIR;
    if (!agentDir) throw new Error("Pi requires TOMIA_AGENT_DIR");
    const sessionDir = state.spec.env.TOMIA_SESSION_DIR;
    const modelsFile = resolve(agentDir, "models.json");
    const modelRuntime = await ModelRuntime.create({
      authPath: resolve(agentDir, "auth.json"),
      modelsPath: existsSync(modelsFile) ? modelsFile : null,
      refreshOnCreate: false,
    });
    const configuredModel = state.spec.model ?? readPiDefaultModel(resolve(agentDir, "settings.json"));
    const model = parseModel(modelRuntime, configuredModel);
    const settings = SettingsManager.inMemory({}, { projectTrusted: true });
    const isLeadInteractive = state.spec.role === "interactive" || state.spec.role === "fusion:lead";
    const piMcpConfig = state.spec.externalMcpServers?.length ? toPiMcpConfig(state.spec.externalMcpServers, state.spec.env) : undefined;
    const hasExternalMcp = Boolean(piMcpConfig && piMcpConfig.servers.length > 0 && state.spec.access !== "read_only");
    const additionalSkillPaths = (state.spec.skillDirs ?? []).filter((dir) => existsSync(dir));
    const loader = new DefaultResourceLoader({
      cwd: state.spec.cwd, agentDir, settingsManager: settings, systemPrompt: isLeadInteractive ? `${state.spec.systemPrompt}\nWhen key requirements or technical choices are ambiguous, prefer calling the ask_user tool to confirm with the user; if you have multiple questions, pass all of them in one ask_user call via the questions array instead of calling ask_user multiple times in parallel.` : state.spec.systemPrompt,
      ...(additionalSkillPaths.length > 0 ? { additionalSkillPaths } : {}),
      ...(hasExternalMcp && piMcpConfig ? { extensionFactories: [createMcpExtension({ loadConfig: () => piMcpConfig, startupWaitMs: 10_000 })] } : {}),
      noExtensions: true, noPromptTemplates: true, noThemes: true,
    });
    await loader.reload();
    const manager = state.spec.engineSessionRef
      ? SessionManager.open(state.spec.engineSessionRef, sessionDir, state.spec.cwd)
      : SessionManager.create(state.spec.cwd, sessionDir);
    const tools = [...createPiGuardedTools(state), ...this.tools(state)];
    const result = await createAgentSession({
      cwd: state.spec.cwd, agentDir, modelRuntime, model, settingsManager: settings, resourceLoader: loader, sessionManager: manager,
      ...(state.spec.effort ? { thinkingLevel: state.spec.effort as "low" | "medium" | "high" | "xhigh" | "max" } : {}),
      customTools: tools,
    });
    if (hasExternalMcp) await result.session.bindExtensions({});
    if (state.spec.access === "read_only") result.session.setActiveToolsByName(["read", "grep", "find", "ls", ...tools.map((tool) => tool.name).filter((name) => !["bash", "edit", "write"].includes(name))]);
    state.session = result.session;
    state.modelRuntime = modelRuntime;
    state.spec.engineSessionRef = manager.getSessionFile() ?? manager.getSessionId();
    state.events.push({ type: "session.opened", ref: state.spec.engineSessionRef });
    result.session.subscribe((event) => this.onEvent(state, event));
  }

  private tools(state: PiState): ReturnType<typeof defineTool>[] {
    const readArtifact = this.readArtifact;
    const names = new Set(selectPiToolNames(state.spec.role, Boolean(state.spec.onSidekickRun), Boolean(state.spec.imageTools)));
    const tools: ReturnType<typeof defineTool>[] = [];
    if (names.has("report")) tools.push(defineTool({
      name: "report", label: "Report", description: "Report the turn outcome to Tomia.",
      parameters: Type.Object({
        status: Type.Union([Type.Literal("done"), Type.Literal("blocked"), Type.Literal("needs_input")]),
        summary: Type.String(), artifacts: Type.Optional(Type.Array(Type.String())), question: Type.Optional(Type.String()),
      }),
      async execute(_id, params) {
        state.report = params as TurnReport;
        return { content: [{ type: "text", text: "Report received" }], details: {} };
      },
    }));
    if (names.has("artifact_get")) tools.push(defineTool({
      name: "artifact_get", label: "Artifact read", description: "Read a Tomia artifact by URI.",
      parameters: Type.Object({ uri: Type.String(), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()), grep: Type.Optional(Type.String()) }),
      async execute(_id, params) {
        const value = await readArtifact(params.uri, params);
        return { content: [{ type: "text", text: value }], details: {} };
      },
    }));
    if (names.has("ask_user")) tools.push(buildPiAskUserTool(state));
    if (names.has("update_plan")) tools.push(defineTool({
      name: "update_plan",
      label: "Update plan",
      description: "Show or update the live step-by-step task checklist (3-8 concise steps) during multi-step work. Always send the full ordered list; mark active step(s) in_progress and finished steps completed.",
      parameters: Type.Object({
        steps: Type.Array(Type.Object({
          title: Type.String(),
          status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]),
        })),
      }),
      async execute(_id, params) {
        const steps = Array.isArray(params.steps) ? params.steps : [];
        const done = steps.filter((step) => step.status === "completed").length;
        return { content: [{ type: "text", text: `Plan updated (${done}/${steps.length} completed)` }], details: { steps } };
      },
    }));
    if (names.has("sidekick_run") && state.spec.onSidekickRun) {
      const onSidekickRun = state.spec.onSidekickRun;
      tools.push(defineTool({
        name: "sidekick_run", label: "Sidekick run",
        description: "Delegate execution, multi-file edits, exploration, or verification to the persistent Sidekick agent.",
        parameters: Type.Object({
          brief: Type.String(),
          mode: Type.Optional(Type.Union([Type.Literal("execute"), Type.Literal("explore"), Type.Literal("verify")])),
          constraints: Type.Optional(Type.Array(Type.String())),
          acceptance: Type.Optional(Type.Array(Type.String())),
          target_files: Type.Optional(Type.Array(Type.String())),
          reset_context: Type.Optional(Type.Boolean()),
        }),
        async execute(_id, params) {
          const result = await onSidekickRun(params as FusionDelegationInput);
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: {} };
        },
      }));
    }
    if (state.spec.imageTools && names.has("list_image_models")) {
      const imageTools = state.spec.imageTools;
      tools.push(defineTool({
        name: "list_image_models", label: "List image models",
        description: "List available image generation and editing models across configured custom providers and Magpie, including the active default model.",
        parameters: Type.Object({}),
        async execute() {
          const catalog = await imageTools.listModels();
          return { content: [{ type: "text", text: JSON.stringify(catalog, null, 2) }], details: {} };
        },
      }));
    }
    if (state.spec.imageTools && names.has("generate_image")) {
      const imageTools = state.spec.imageTools;
      tools.push(defineTool({
        name: "generate_image", label: "Generate image",
        description: "Generate a new image or edit/restyle existing images using configured image models (custom providers or Magpie). Use whenever the user asks to draw, design, create, animate a GIF, or edit an image (poster, illustration, avatar, icon, wallpaper, animated GIF, photo edit, background change). For editing an attached or previously generated image, set mode='edit' and/or pass input_images (artifact:// URIs, workspace image paths, or 'latest'). Use output_format ('png', 'jpeg', 'webp', 'gif') to request a specific format; GIF output supports frame_count (2-16) and frame_duration_ms (20-2000) on compatible models.",
        parameters: Type.Object({
          prompt: Type.String(),
          model: Type.Optional(Type.String()),
          provider_id: Type.Optional(Type.String()),
          size: Type.Optional(Type.String()),
          aspect_ratio: Type.Optional(Type.String()),
          mode: Type.Optional(Type.Union([Type.Literal("generate"), Type.Literal("edit")])),
          input_images: Type.Optional(Type.Array(Type.String())),
          output_format: Type.Optional(Type.Union([Type.Literal("png"), Type.Literal("jpeg"), Type.Literal("webp"), Type.Literal("gif")])),
          frame_count: Type.Optional(Type.Integer({ minimum: 2, maximum: 16 })),
          frame_duration_ms: Type.Optional(Type.Integer({ minimum: 20, maximum: 2000 })),
          save_path: Type.Optional(Type.String()),
        }),
        async execute(_id, params, signal) {
          const result = await imageTools.generate(params as Parameters<typeof imageTools.generate>[0], signal);
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: {} };
        },
      }));
    }
    return tools;
  }

  private onEvent(state: PiState, event: { type: string } & RecordValue): void {
    applyPiEvent(state, event);
  }

  private require(handle: SessionHandle): PiState {
    const state = this.states.get(handle.sessionId);
    if (!state) throw new Error(`Pi session not found: ${handle.sessionId}`);
    return state;
  }
}

export function buildPiAskUserTool(state: PiState): ReturnType<typeof defineTool> {
  const optionSchema = Type.Object({
    label: Type.String(),
    description: Type.Optional(Type.String()),
    preview: Type.Optional(Type.String()),
  });
  return defineTool({
    name: "ask_user", label: "Ask user",
    description: "Ask the user structured clarifying questions (single choice, multi-select, or text input) and wait for their answer. When asking multiple questions, bundle all of them into the `questions` array of a single `ask_user` call instead of making parallel `ask_user` calls.",
    parameters: Type.Object({
      title: Type.Optional(Type.String()),
      questions: Type.Optional(Type.Array(Type.Object({
        id: Type.Optional(Type.String()),
        header: Type.Optional(Type.String()),
        question: Type.String(),
        multiSelect: Type.Optional(Type.Boolean()),
        allowOther: Type.Optional(Type.Boolean()),
        secret: Type.Optional(Type.Boolean()),
        options: Type.Optional(Type.Array(optionSchema)),
      }))),
      question: Type.Optional(Type.String()),
      header: Type.Optional(Type.String()),
      multiSelect: Type.Optional(Type.Boolean()),
      allowOther: Type.Optional(Type.Boolean()),
      secret: Type.Optional(Type.Boolean()),
      options: Type.Optional(Type.Array(optionSchema)),
    }),
    async execute(toolCallId, params) {
      const requestId = toolCallId || `pi-ask-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const normalized = normalizePiAskUser(params as Record<string, unknown>);
      state.events.push({ type: "question.asked", requestId, detail: normalized });
      const decision = await new Promise((resolveDecision) => state.approvals.set(requestId, resolveDecision));
      const result = buildPiAskUserResult(normalized, decision);
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });
}

export function applyPiEvent(state: PiState, event: { type: string } & RecordValue): void {
  if (event.type === "agent_start") {
    state.text = "";
    state.lastAssistantStopReason = undefined;
    state.lastAssistantError = undefined;
  } else if (event.type === "message_update") {
    const assistantEvent = event.assistantMessageEvent as RecordValue | undefined;
    const delta = assistantEvent?.type === "text_delta" && typeof assistantEvent.delta === "string" ? assistantEvent.delta : "";
    if (delta) {
      state.text += delta;
      state.events.push({ type: "message.delta", text: delta });
    } else if (assistantEvent?.type === "thinking_delta" && typeof assistantEvent.delta === "string" && assistantEvent.delta) {
      state.events.push({ type: "reasoning.delta", text: assistantEvent.delta });
    }
  } else if (event.type === "message_end") {
    const message = event.message as RecordValue;
    if (message.role === "assistant") {
      state.lastAssistantStopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
      state.lastAssistantError = typeof message.errorMessage === "string" ? message.errorMessage : undefined;
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (!block || typeof block !== "object") continue;
          const image = block as RecordValue;
          if (image.type === "image" && typeof image.data === "string") {
            state.events.push({ type: "message.image", mimeType: String(image.mimeType ?? "image/png"), data: image.data });
          }
        }
      }
      const text = blocksText(message.content);
      if (text) { state.text = text; state.events.push({ type: "message.completed", text }); }
    }
  } else if (event.type === "tool_execution_start") {
    state.events.push({ type: "tool.started", name: String(event.toolName), input: event.args, ...(event.toolCallId ? { toolCallId: String(event.toolCallId) } : {}) });
  } else if (event.type === "tool_execution_update") {
    const partial = event.partialResult;
    const delta = typeof partial === "string" ? partial : blocksText((partial as RecordValue | undefined)?.content);
    if (delta) state.events.push({ type: "tool.output", name: String(event.toolName ?? "tool"), ...(event.toolCallId ? { toolCallId: String(event.toolCallId) } : {}), delta });
  } else if (event.type === "tool_execution_end") {
    state.events.push({ type: "tool.completed", name: String(event.toolName), output: event.result, ...(event.toolCallId ? { toolCallId: String(event.toolCallId) } : {}) });
  } else if (event.type === "compaction_start") {
    state.events.push({ type: "turn.status", phase: "compacting" });
  } else if (event.type === "compaction_end" && !event.aborted) {
    state.events.push({ type: "context.compacted" });
  } else if (event.type === "auto_retry_start" || event.type === "summarization_retry_scheduled") {
    const attempt = typeof event.attempt === "number" ? event.attempt : undefined;
    const maxAttempts = typeof event.maxAttempts === "number" ? event.maxAttempts : undefined;
    const retryDelayMs = typeof event.delayMs === "number" ? event.delayMs : undefined;
    const message = typeof event.errorMessage === "string" && event.errorMessage.trim() ? event.errorMessage.trim() : undefined;
    state.events.push({
      type: "turn.retrying",
      ...(attempt !== undefined ? { attempt } : {}),
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
      ...(message ? { message } : {}),
    });
  } else if (event.type === "agent_end") {
    if (event.willRetry === true) return;
    state.turnSettled = true;
    const stats = state.session?.getSessionStats();
    const totals = {
      input: stats?.tokens.input ?? 0,
      output: stats?.tokens.output ?? 0,
      cacheRead: stats?.tokens.cacheRead ?? 0,
      cacheWrite: stats?.tokens.cacheWrite ?? 0,
      cost: typeof stats?.cost === "number" && Number.isFinite(stats.cost) ? stats.cost : 0,
    };
    state.events.push({ type: "usage.reported", usage: mapPiUsage(totals, state.usage, state.session?.getContextUsage()) });
    state.usage = totals;
    if (state.lastAssistantStopReason === "error") {
      state.events.push({ type: "turn.failed", kind: "engine_error", message: state.lastAssistantError || "Pi model request failed" });
      return;
    }
    if (state.report) state.events.push({ type: "message.completed", text: JSON.stringify(state.report), structured: state.report });
    const outcome = state.lastAssistantStopReason === "aborted" ? "interrupted" : state.report?.status === "blocked" ? "blocked" : state.report?.status === "needs_input" ? "needs_input" : "done";
    state.events.push({ type: "turn.completed", outcome });
  } else if (event.type === "auto_retry_end") {
    if (event.success === false) {
      state.turnSettled = true;
      state.events.push({ type: "turn.failed", kind: "engine_error", message: String(event.finalError || state.lastAssistantError || "Pi auto-retry failed") });
    } else if (event.success === true) {
      state.events.push({ type: "turn.status", phase: "thinking" });
    }
  }
}

function blocksText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block): block is { type: "text"; text: string } => Boolean(block && typeof block === "object" && (block as RecordValue).type === "text")).map((block) => block.text).join("");
}

function parseModel(runtime: ModelRuntime, value?: string) {
  if (value) {
    const slash = value.indexOf("/");
    if (slash < 1) throw new Error(`Pi model must be provider/model: ${value}`);
    const model = runtime.getModel(value.slice(0, slash), value.slice(slash + 1));
    if (!model) throw new Error(`Pi model not found: ${value}`);
    return model;
  }
  const available = runtime.getAvailableSnapshot();
  const first = available[0];
  if (!first) throw new Error("Pi has no configured model; set role model or connect a provider");
  return first;
}

function readPiDefaultModel(settingsPath: string): string | undefined {
  if (!existsSync(settingsPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    const provider = typeof parsed.defaultProvider === "string" ? parsed.defaultProvider : "";
    const model = typeof parsed.defaultModel === "string" ? parsed.defaultModel : "";
    if (provider && model) return `${provider}/${model}`;
    return model || undefined;
  } catch {
    return undefined;
  }
}

export function buildPiImages(input: TurnInput): Array<{ type: "image"; mimeType: string; data: string }> {
  return (input.images ?? []).map((image) => ({
    type: "image" as const,
    mimeType: image.mime_type,
    data: readFileSync(image.local_path).toString("base64"),
  }));
}

export function mapPiUsage(totals: PiTotals, prev: PiTotals, context: ContextUsage | undefined): Usage {
  const deltaInput = Math.max(0, totals.input - prev.input);
  const deltaCacheRead = Math.max(0, totals.cacheRead - prev.cacheRead);
  const deltaCacheWrite = Math.max(0, (totals.cacheWrite ?? 0) - (prev.cacheWrite ?? 0));
  const deltaCost = Math.max(0, (totals.cost ?? 0) - (prev.cost ?? 0));
  return {
    input_tokens: deltaInput + deltaCacheRead + deltaCacheWrite, output_tokens: Math.max(0, totals.output - prev.output),
    cached_input_tokens: deltaCacheRead, cost_usd: deltaCost,
    ...(totals.cacheWrite !== undefined || prev.cacheWrite !== undefined ? { cache_write_input_tokens: deltaCacheWrite } : {}),
    ...(context && context.tokens !== null ? { context_tokens: context.tokens, context_window: context.contextWindow } : {}),
  };
}

function drainPiApprovals(state: PiState, reason: string): void {
  for (const resolveDecision of state.approvals.values()) resolveDecision({ approved: false, reason });
  state.approvals.clear();
}

export async function askPiPermission(state: PiState, toolCallId: string, tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("aborted");
  const requestId = toolCallId || `pi-perm-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  state.events.push({ type: "approval.requested", requestId, kind: "permission", detail: { tool, input } });
  const decision = await new Promise<unknown>((resolveDecision) => {
    const onAbort = () => {
      if (!state.approvals.delete(requestId)) return;
      resolveDecision({ approved: false, reason: "aborted" });
    };
    state.approvals.set(requestId, (value) => {
      signal?.removeEventListener("abort", onAbort);
      resolveDecision(value);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  const approved = decision === true || decision === "allow" || (typeof decision === "object" && decision !== null && Boolean((decision as { approved?: unknown }).approved));
  if (!approved) {
    const reason = typeof decision === "object" && decision !== null && typeof (decision as { reason?: unknown }).reason === "string"
      ? (decision as { reason: string }).reason
      : "Denied by Tomia policy";
    throw new Error(reason);
  }
}

export function guardPiToolAccess(spec: Pick<SessionSpec, "cwd" | "access" | "role">, toolName: string, params: Record<string, unknown>): void {
  const file = typeof params.path === "string" ? params.path : undefined;
  const isRead = toolName === "read";
  if (isRead) {
    if (file) {
      const forbidden = isForbiddenWorkspacePath(resolve(spec.cwd, file));
      if (forbidden) throw new Error(forbidden);
    }
    return;
  }
  if (spec.access === "read_only") {
    if (toolName === "bash" && spec.role === "collab:deliverer") return;
    throw new Error("Read-only mode prohibits mutating tools");
  }
  if (file) {
    const absolute = resolve(spec.cwd, file);
    const forbidden = isForbiddenWorkspacePath(absolute);
    if (forbidden) throw new Error(forbidden);
    if (!isWithinDirectory(spec.cwd, absolute)) {
      throw new Error(`Path outside worker scope: ${file}`);
    }
  }
}

function wrapPiFileTool<T extends ReturnType<typeof createReadTool> | ReturnType<typeof createWriteTool> | ReturnType<typeof createEditTool>>(
  base: T,
  state: PiState,
  policyToolName: "Read" | "Write" | "Edit",
  requireApproval: boolean,
): ReturnType<typeof defineTool> {
  const runtimeBase = base as T & { promptSnippet?: string; promptGuidelines?: readonly string[] };
  const baseExecute = base.execute as (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx?: unknown) => ReturnType<typeof base.execute>;
  return defineTool({
    name: base.name,
    label: base.label,
    description: base.description,
    promptSnippet: runtimeBase.promptSnippet,
    promptGuidelines: runtimeBase.promptGuidelines ? [...runtimeBase.promptGuidelines] : undefined,
    parameters: base.parameters,
    outputSchema: base.outputSchema,
    constrainedSampling: base.constrainedSampling,
    prepareArguments: base.prepareArguments,
    executionMode: base.executionMode,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const input = params as Record<string, unknown>;
      guardPiToolAccess(state.spec, base.name, input);
      if (requireApproval) await askPiPermission(state, toolCallId, policyToolName, input, signal);
      return baseExecute(toolCallId, input, signal, onUpdate, ctx);
    },
  });
}

export function createPiGuardedTools(state: PiState): ReturnType<typeof defineTool>[] {
  const bash = createPiBashTool(state.spec.cwd, state.spec.env, async (toolCallId, command, params, signal) => {
    guardPiToolAccess(state.spec, "bash", params);
    await askPiPermission(state, toolCallId, "Bash", { ...params, command }, signal);
  });
  return [
    bash,
    wrapPiFileTool(createReadTool(state.spec.cwd), state, "Read", false),
    wrapPiFileTool(createWriteTool(state.spec.cwd), state, "Write", true),
    wrapPiFileTool(createEditTool(state.spec.cwd), state, "Edit", true),
  ];
}

export function assertPiImageSupport(session: { model?: { id?: string; input?: unknown } }, configuredModel?: string): void {
  const input = session.model?.input;
  if (Array.isArray(input) && !input.includes("image")) {
    throw new Error(`当前 Pi 模型（${configuredModel ?? session.model?.id ?? "unknown"}）不支持图片输入，请切换支持视觉的模型后再试`);
  }
}

export function selectPiToolNames(role: string, hasSidekickRun: boolean, hasImageTools = false): string[] {
  const imageTools = hasImageTools ? ["list_image_models", "generate_image"] : [];
  if (role === "interactive" || role === "assistant") return ["artifact_get", "ask_user", "update_plan", ...imageTools];
  if (role === "fusion:lead") return hasSidekickRun ? ["artifact_get", "ask_user", "update_plan", "sidekick_run", ...imageTools] : ["artifact_get", "ask_user", "update_plan", ...imageTools];
  if (role === "fusion:sidekick" || role.startsWith("collab:")) return ["artifact_get"];
  return ["report", "artifact_get", "ask_user", "update_plan", ...imageTools];
}
