import { z } from "zod";

export const reviewJsonSchema = z.toJSONSchema(z.object({
  verdict: z.enum(["approve", "request_changes"]),
  summary: z.string(),
  findings: z.array(z.object({
    severity: z.enum(["blocker", "major", "minor", "nit"]),
    file: z.string(),
    line: z.number().int().nonnegative(),
    title: z.string(),
    detail: z.string(),
    suggestion: z.string(),
    previous_id: z.string().optional(),
  })),
}));

export const turnReportJsonSchema = z.toJSONSchema(z.object({
  status: z.enum(["done", "blocked", "needs_input"]),
  summary: z.string(),
  artifacts: z.array(z.string()).optional(),
  question: z.string().optional(),
}));

export function outputSchema(name: "review_verdict" | "turn_report" | undefined): unknown {
  if (name === "review_verdict") return reviewJsonSchema;
  if (name === "turn_report") return turnReportJsonSchema;
  return undefined;
}

export const taskPlanJsonSchema = z.toJSONSchema(z.object({
  tasks: z.array(z.object({
    id: z.string(), title: z.string(), goal: z.string(), acceptance: z.array(z.string()).min(1),
    scope: z.object({ paths: z.array(z.string()).min(1), allow_test_removal: z.boolean().optional() }),
    non_goals: z.array(z.string()), depends_on: z.array(z.string()), priority: z.number().optional(),
  })),
}));
