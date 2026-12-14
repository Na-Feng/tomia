import { z } from "zod";
import { parseReview } from "./review.js";
import { MAX_COLLAB_ROLE_INSTRUCTIONS } from "./types.js";
import type { CollabRoleId, DeliveryVerdict, PlanBundle, ReviewVerdict } from "./types.js";

export const COLLAB_ROLES = ["analyst", "executor", "reviewer", "deliverer"] as const satisfies readonly CollabRoleId[];
export const COLLAB_ROLE_LABELS: Record<CollabRoleId, string> = { analyst: "需求确认者", executor: "执行者", reviewer: "审查者", deliverer: "交付者" };

export const collabRoleProfileSchema = z.object({
  engine: z.enum(["claude-code", "codex", "antigravity", "pi", "acp"]),
  provider_source: z.enum(["native", "magpie", "custom"]),
  provider_id: z.string().optional(),
  magpie_base_url: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  instructions: z.string().max(MAX_COLLAB_ROLE_INSTRUCTIONS).optional(),
});

export const collabConfigSchema = z.object({
  roles: z.object({
    analyst: collabRoleProfileSchema,
    executor: collabRoleProfileSchema,
    reviewer: collabRoleProfileSchema,
    deliverer: collabRoleProfileSchema,
  }),
  max_delivery_rounds: z.number().int().min(0).max(10),
  max_task_review_rounds: z.number().int().min(1).max(10),
  confirm_plan: z.boolean().optional(),
});

export const collabOverridesSchema = z.object({
  roles: z.object({
    analyst: collabRoleProfileSchema.optional(),
    executor: collabRoleProfileSchema.optional(),
    reviewer: collabRoleProfileSchema.optional(),
    deliverer: collabRoleProfileSchema.optional(),
  }).optional(),
  max_delivery_rounds: z.number().int().min(0).max(10).optional(),
  max_task_review_rounds: z.number().int().min(1).max(10).optional(),
  confirm_plan: z.boolean().optional(),
});

export const acceptanceItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  verification: z.string().min(1),
});

export const collabTaskSpecSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  acceptance: z.array(z.string().min(1)).min(1),
  target_files: z.array(z.string()),
});

export const planBundleSchema = z.object({
  spec_markdown: z.string().min(1),
  assumptions: z.array(z.string()).default([]),
  acceptance_criteria: z.array(acceptanceItemSchema).min(1),
  tasks: z.array(collabTaskSpecSchema).min(1),
});

export const deliveryCheckResultSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: z.enum(["PASS", "FAIL"]),
  evidence: z.string().min(1),
});

export const deliveryVerdictSchema = z.object({
  verdict: z.enum(["PASS", "FAIL"]),
  checklist: z.array(deliveryCheckResultSchema).min(1),
  rework_tasks: z.array(collabTaskSpecSchema).optional(),
  conclusion_markdown: z.string().min(1),
});

export const planBundleJsonSchema = z.toJSONSchema(planBundleSchema);
export const deliveryVerdictJsonSchema = z.toJSONSchema(deliveryVerdictSchema);

export function extractJsonCandidates(text: string): unknown[] {
  const out: unknown[] = [];
  const fence = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  const blocks: string[] = [];
  for (const match of text.matchAll(fence)) blocks.push(match[1] ?? "");
  for (const block of blocks.reverse()) pushJson(out, block.trim());
  const ranges: Array<{ start: number; end: number }> = [];
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          ranges.push({ start: i, end: j + 1 });
          break;
        }
        if (depth < 0) break;
      }
    }
  }
  const topLevel = ranges.filter((range) => !ranges.some((other) => other !== range && other.start <= range.start && other.end >= range.end));
  for (const range of topLevel) pushJson(out, text.slice(range.start, range.end));
  return out;
}

export function parsePlanBundle(structured: unknown, text: string): PlanBundle {
  const errors: string[] = [];
  for (const candidate of [structured, ...extractJsonCandidates(text)]) {
    if (candidate === undefined || candidate === null) continue;
    try {
      const parsed = planBundleSchema.parse(candidate) as PlanBundle;
      assertUnique(parsed.acceptance_criteria.map((item) => item.id), "验收项 ID");
      assertUnique(parsed.tasks.map((item) => item.id), "任务 ID");
      return parsed;
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new Error(`无法解析需求确认者输出的 PlanBundle：${errors.join("；") || "未找到有效 JSON"}`);
}

export function parseReviewVerdictFromTurn(structured: unknown, text: string): ReviewVerdict {
  const errors: string[] = [];
  for (const candidate of [structured, ...extractJsonCandidates(text)]) {
    if (candidate === undefined || candidate === null) continue;
    try { return parseReview(candidate); } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  }
  throw new Error(`无法解析审查者输出的 ReviewVerdict：${errors.join("；") || "未找到有效 JSON"}`);
}

export function parseDeliveryVerdict(
  structured: unknown,
  text: string,
  options: { expectedAcIds?: string[]; requireReworkOnFail?: boolean } = {},
): DeliveryVerdict {
  const errors: string[] = [];
  for (const candidate of [structured, ...extractJsonCandidates(text)]) {
    if (candidate === undefined || candidate === null) continue;
    try {
      const parsed = deliveryVerdictSchema.parse(candidate) as DeliveryVerdict;
      const expected = options.expectedAcIds?.filter(Boolean) ?? [];
      if (expected.length > 0) {
        const actual = new Set(parsed.checklist.map((item) => item.id));
        const missing = expected.filter((id) => !actual.has(id));
        if (missing.length) throw new Error(`DeliveryVerdict 未覆盖全部验收项，缺少：${missing.join(", ")}`);
      }
      if (parsed.verdict === "PASS" && parsed.checklist.some((item) => item.status === "FAIL")) {
        throw new Error("DeliveryVerdict 不一致：verdict 为 PASS 但存在 FAIL 验收项");
      }
      if (parsed.verdict === "FAIL" && options.requireReworkOnFail && (!parsed.rework_tasks || parsed.rework_tasks.length === 0)) {
        throw new Error("DeliveryVerdict 为 FAIL 时必须提供非空 rework_tasks");
      }
      return parsed;
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new Error(`无法解析交付者输出的 DeliveryVerdict：${errors.join("；") || "未找到有效 JSON"}`);
}

function pushJson(out: unknown[], source: string): void {
  if (!source.trim().startsWith("{")) return;
  try { out.push(JSON.parse(source)); } catch { /* ignore non-JSON snippets */ }
}

function assertUnique(ids: string[], label: string): void {
  if (ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length) throw new Error(`${label}必须非空且唯一`);
}
