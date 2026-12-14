import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ReviewFinding, ReviewVerdict, StageSpec } from "./types.js";

const findingSchema = z.object({
  id: z.string().optional(),
  previous_id: z.string().optional(),
  severity: z.enum(["blocker", "major", "minor", "nit"]),
  file: z.string(),
  line: z.number().int().nonnegative(),
  title: z.string(),
  detail: z.string(),
  suggestion: z.string(),
});

export const reviewVerdictSchema = z.object({
  verdict: z.enum(["approve", "request_changes"]),
  summary: z.string(),
  findings: z.array(findingSchema),
});

export function parseReview(value: unknown): ReviewVerdict {
  const parsed = reviewVerdictSchema.parse(value);
  const findings = parsed.findings.map((finding) => ({ ...finding, id: finding.id ?? randomUUID() }));
  return { ...parsed, findings };
}

export function blockingFindings(verdict: ReviewVerdict, stage: StageSpec): ReviewFinding[] {
  const levels = new Set(stage.block_on ?? ["blocker", "major"]);
  return verdict.findings.filter((finding) => levels.has(finding.severity));
}

export function shouldApprove(verdict: ReviewVerdict, stage: StageSpec): boolean {
  return blockingFindings(verdict, stage).length === 0;
}

export function hasConverged(verdict: ReviewVerdict, history: ReviewFinding[][], stage: StageSpec): boolean {
  const blocking = blockingFindings(verdict, stage);
  const repeatLimit = stage.convergence?.repeat_finding_limit ?? 2;
  const fingerprint = (finding: ReviewFinding): string => `${finding.file}:${finding.title.toLowerCase()}`;
  for (const finding of blocking) {
    const chain = new Set([finding.previous_id, finding.id].filter(Boolean));
    let count = 0;
    for (const round of history) for (const previous of round) {
      if (chain.has(previous.id) || chain.has(previous.previous_id) || fingerprint(previous) === fingerprint(finding)) count++;
    }
    if (count >= repeatLimit) return true;
  }
  const rounds = stage.convergence?.non_decreasing_rounds ?? 2;
  if (history.length < rounds) return false;
  const recent = history.slice(-rounds).map((round) => blockingFindings({ verdict: "request_changes", summary: "", findings: round }, stage).length);
  return recent.every((count, index) => index > 0 && count >= (recent[index - 1] ?? 0));
}

export function reviewInstruction(previous?: ReviewFinding[]): string {
  return [
    "审查当前检查点提交。只报告真实问题。",
    "最后一个 JSON 对象必须符合：{verdict:approve|request_changes,summary,findings:[{severity:blocker|major|minor|nit,file,line,title,detail,suggestion,previous_id?}]}。",
    previous?.length ? "上一轮问题：\n" + JSON.stringify(previous, null, 2) : "",
  ].filter(Boolean).join("\n");
}
