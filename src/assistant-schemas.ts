import { z } from "zod";
import { collabRoleProfileSchema } from "./collab-schemas.js";
import type { AssistantRecord } from "./types.js";

export const ASSISTANT_LIMITS = {
  maxAssistants: 50,
  maxName: 24,
  maxDescription: 200,
  maxPrompt: 8000,
  maxAvatarBytes: 512 * 1024,
  maxEmojiLength: 8,
} as const;

export const ASSISTANT_PRESET_AVATARS = [
  "role-analyst", "role-executor", "role-reviewer", "role-deliverer",
  "state-thinking", "state-coding", "state-done", "state-alert", "state-loading", "state-sleep", "state-wave",
  "state-idea", "state-love", "state-cheer", "state-focus",
  "scene-coffee", "scene-crown", "scene-explore", "scene-idea", "scene-warning", "scene-empty-box",
  "scene-search", "scene-review", "scene-trace", "scene-archive",
] as const;

export const assistantToneSchema = z.enum(["blue", "green", "amber", "rose", "violet", "slate"]);

export const assistantAvatarSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("preset"), key: z.enum(ASSISTANT_PRESET_AVATARS) }),
  z.object({ kind: z.literal("emoji"), value: z.string().trim().min(1).max(8), tone: assistantToneSchema }),
  z.object({ kind: z.literal("image"), artifact_uri: z.string().trim().min(1) }),
]);

export const assistantProfileSchema = collabRoleProfileSchema.pick({
  engine: true, provider_source: true, provider_id: true, magpie_base_url: true, model: true, effort: true,
});

const assistantNameSchema = z.string().trim().min(1, "助手名称不能为空").max(ASSISTANT_LIMITS.maxName)
  .refine((value) => !/[\s@]/.test(value), "助手名称不能包含空白或 @");

export const assistantSaveInputSchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: assistantNameSchema,
  avatar: assistantAvatarSchema,
  description: z.string().trim().max(ASSISTANT_LIMITS.maxDescription).optional(),
  profile: assistantProfileSchema,
  system_prompt: z.string().max(ASSISTANT_LIMITS.maxPrompt).default(""),
  access: z.enum(["write", "read_only"]),
  enabled: z.boolean().optional(),
});

export const assistantRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  avatar: assistantAvatarSchema,
  description: z.string().optional(),
  profile: assistantProfileSchema,
  system_prompt: z.string(),
  access: z.enum(["write", "read_only"]),
  enabled: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
});

export type AssistantSaveInput = z.infer<typeof assistantSaveInputSchema>;

export function normalizeAssistantName(name: string): string {
  return name.trim().toLowerCase();
}

export function parseAssistantRecord(value: unknown): AssistantRecord {
  return assistantRecordSchema.parse(value) as AssistantRecord;
}
