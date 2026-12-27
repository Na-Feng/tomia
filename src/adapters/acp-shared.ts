import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { ContentBlock, CreateElicitationRequest, CreateElicitationResponse } from "@agentclientprotocol/sdk";
import { findSystemBinary } from "./engine-binaries.js";
import { buildElicitationResponse, normalizeElicitationToQuestion } from "./question-shared.js";
import { toAcpMcpServers } from "../external-mcp.js";
import type { EngineEvent, SessionSpec, TurnInput, Usage } from "../types.js";
import type { AsyncQueue } from "./util.js";

export const ACP_CLIENT_CAPABILITIES = { elicitation: { form: {}, url: {} } };
export const ACP_CONNECT_TIMEOUT_MS = 120_000;

export async function handleAcpElicitation(
  state: { sessionId?: string; events: AsyncQueue<EngineEvent>; approvals: Map<string, (decision: unknown) => void> },
  params: CreateElicitationRequest,
): Promise<CreateElicitationResponse> {
  if ("sessionId" in params && typeof params.sessionId === "string" && state.sessionId && params.sessionId !== state.sessionId) {
    throw new Error("Elicitation for another session");
  }
  const requestId =
    "elicitationId" in params && typeof params.elicitationId === "string" && params.elicitationId ? params.elicitationId
    : "toolCallId" in params && typeof params.toolCallId === "string" && params.toolCallId ? params.toolCallId
    : "requestId" in params && params.requestId !== undefined && params.requestId !== null ? String(params.requestId)
    : `elicitation-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const normalized = normalizeElicitationToQuestion(params);
  state.events.push({ type: "question.asked", requestId, detail: normalized });
  const decision = await new Promise((resolveDecision) => state.approvals.set(requestId, resolveDecision));
  return buildElicitationResponse(normalized, decision) as CreateElicitationResponse;
}

export type RecordValue = Record<string, unknown>;

export interface AcpEventState {
  text: string;
  costSeen: number;
  toolNames: Map<string, string>;
  events: AsyncQueue<EngineEvent>;
}

export function resolveAgyBinary(customBinary?: string, home = homedir()): string {
  return findSystemBinary("agy", customBinary, { home }) ?? (customBinary?.trim() || "agy");
}

export function buildAcpPrompt(input: TurnInput, appendSchema = false): ContentBlock[] {
  let text = input.text;
  if (appendSchema && input.outputSchema !== undefined) {
    text += "\n\nReturn ONLY a single valid JSON object matching this JSON Schema (no markdown prose outside JSON):\n" + JSON.stringify(input.outputSchema);
  }
  return [
    { type: "text", text },
    ...(input.images ?? []).map((image) => ({
      type: "image" as const,
      mimeType: image.mime_type,
      data: readFileSync(image.local_path).toString("base64"),
    })),
  ];
}

export function buildAcpMcpServers(spec: SessionSpec) {
  return toAcpMcpServers(
    spec.externalMcpServers ?? [],
    spec.mcpUrl && spec.mcpToken ? { url: spec.mcpUrl, token: spec.mcpToken } : undefined,
    spec.env,
  );
}

export function mapAcpUsage(update: RecordValue, costSeen: number): { usage: Usage; costSeen: number } {
  const cost = (update.cost as RecordValue | null | undefined)?.amount;
  const total = typeof cost === "number" ? cost : costSeen;
  const input = typeof update.inputTokens === "number" ? update.inputTokens : typeof update.input_tokens === "number" ? update.input_tokens : 0;
  const output = typeof update.outputTokens === "number" ? update.outputTokens : typeof update.output_tokens === "number" ? update.output_tokens : 0;
  const cached = [update.cachedReadTokens, update.cachedInputTokens, update.cached_input_tokens].find((value) => typeof value === "number") as number | undefined;
  return {
    costSeen: total,
    usage: {
      input_tokens: input, output_tokens: output, cost_usd: Math.max(0, total - costSeen),
      ...(cached !== undefined ? { cached_input_tokens: cached } : {}),
      ...(typeof update.used === "number" ? { context_tokens: update.used } : {}),
      ...(typeof update.size === "number" ? { context_window: update.size } : {}),
    },
  };
}

export function mapAcpPromptUsage(response: RecordValue): Usage | undefined {
  const usage = response.usage as RecordValue | null | undefined;
  if (!usage) return undefined;
  const input = typeof usage.inputTokens === "number" ? usage.inputTokens : typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
  const output = typeof usage.outputTokens === "number" ? usage.outputTokens : typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
  const cached = [usage.cachedReadTokens, usage.cachedInputTokens, usage.cached_input_tokens].find((value) => typeof value === "number") as number | undefined;
  if (input <= 0 && output <= 0) return undefined;
  return { input_tokens: input, output_tokens: output, ...(cached !== undefined ? { cached_input_tokens: cached } : {}), cost_usd: 0 };
}

export function applyAcpSessionUpdate(state: AcpEventState, update: RecordValue): void {
  if (update.sessionUpdate === "agent_thought_chunk") {
    const content = update.content as RecordValue;
    const text = content?.type === "text" ? String(content.text ?? "") : "";
    if (text) state.events.push({ type: "reasoning.delta", text });
  } else if (update.sessionUpdate === "agent_message_chunk") {
    const content = update.content as RecordValue;
    if (content?.type === "text") {
      const text = String(content.text ?? "");
      state.text += text;
      state.events.push({ type: "message.delta", text });
    } else if (content?.type === "image" && typeof content.data === "string") {
      state.events.push({ type: "message.image", mimeType: String(content.mimeType ?? "image/png"), data: content.data });
    }
  } else if (update.sessionUpdate === "tool_call") {
    const toolCallId = update.toolCallId ? String(update.toolCallId) : undefined;
    const name = String(update.title ?? update.kind ?? "tool");
    if (toolCallId) state.toolNames.set(toolCallId, name);
    state.events.push({ type: "tool.started", name, input: update.rawInput, ...(toolCallId ? { toolCallId } : {}) });
  } else if (update.sessionUpdate === "tool_call_update" && update.status !== "completed" && update.status !== "failed") {
    const toolCallId = update.toolCallId ? String(update.toolCallId) : undefined;
    const tracked = toolCallId ? state.toolNames.get(toolCallId) : undefined;
    const name = String(update.title ?? tracked ?? update.kind ?? "tool");
    const delta = extractAcpOutputText(update.rawOutput) || extractAcpOutputText(update.content);
    if (delta) state.events.push({ type: "tool.output", name, ...(toolCallId ? { toolCallId } : {}), delta });
  } else if (update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
    const toolCallId = update.toolCallId ? String(update.toolCallId) : undefined;
    const tracked = toolCallId ? state.toolNames.get(toolCallId) : undefined;
    if (toolCallId) state.toolNames.delete(toolCallId);
    const name = String(update.title ?? tracked ?? update.kind ?? "tool");
    state.events.push({ type: "tool.completed", name, output: update.rawOutput ?? update.content ?? update.status, ...(toolCallId ? { toolCallId } : {}) });
  } else if (update.sessionUpdate === "plan") {
    const rawEntries = Array.isArray(update.entries) ? update.entries : (Array.isArray(update.plan) ? update.plan : []);
    const plan = rawEntries
      .filter((entry): entry is RecordValue => Boolean(entry && typeof entry === "object"))
      .map((entry) => ({
        content: String(entry.content ?? entry.step ?? entry.title ?? "").trim(),
        status: String(entry.status ?? "pending"),
      }))
      .filter((entry) => entry.content.length > 0);
    if (plan.length > 0) {
      state.events.push({ type: "tool.started", name: "update_plan", toolCallId: "plan", input: { plan } });
      state.events.push({ type: "tool.completed", name: "update_plan", toolCallId: "plan", output: { ok: true } });
    }
  } else if (update.sessionUpdate === "usage_update") {
    const mapped = mapAcpUsage(update, state.costSeen);
    state.costSeen = mapped.costSeen;
    state.events.push({ type: "usage.reported", usage: mapped.usage });
  } else if (update.sessionUpdate === "compaction_update" && (update.status === "started" || update.status === "in_progress")) {
    state.events.push({ type: "turn.status", phase: "compacting" });
  } else if (update.sessionUpdate === "compaction_update" && update.status === "completed") {
    state.events.push({ type: "context.compacted" });
  } else if (update.sessionUpdate === "notice") {
    const title = typeof update.title === "string" ? update.title.trim() : "";
    const detail = typeof update.detail === "string" ? update.detail.trim() : "";
    const message = title && detail ? `${title}: ${detail}` : (title || detail);
    if (!message) return;
    if (/\b(retry|retrying|rate[- ]?limit|429|529|overloaded)\b|重试|限流/i.test(message)) {
      state.events.push({ type: "turn.retrying", message });
    } else {
      const severity = String(update.severity ?? "info").toLowerCase();
      const level = severity === "error" ? "error" : severity === "warning" || severity === "warn" ? "warn" : "info";
      state.events.push({ type: "diagnostic", level, message });
    }
  }
}

function extractAcpOutputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => extractAcpOutputText(item)).join("");
  if (typeof value !== "object" || !value) return "";
  const record = value as RecordValue;
  if (typeof record.text === "string") return record.text;
  return extractAcpOutputText(record.content);
}

export function selectAcpPermissionOutcome(options: Array<{ optionId: string; kind: string }>, decision: unknown): { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } {
  const approved = typeof decision === "object" && decision !== null && Boolean((decision as RecordValue).approved);
  if (!approved) return { outcome: { outcome: "cancelled" } };
  const option = options.find((item) => item.kind === "allow_once") ?? options.find((item) => item.kind.startsWith("allow"));
  if (!option) throw new Error("Agent offered no allow option");
  return { outcome: { outcome: "selected", optionId: option.optionId } };
}
