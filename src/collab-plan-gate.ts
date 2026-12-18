import type { CollabRunRecord, NormalizedQuestionDetail, PlanBundle } from "./types.js";

export function buildPlanConfirmQuestion(plan: PlanBundle): NormalizedQuestionDetail {
  return {
    source: "generic",
    title: "确认落地方案",
    description: `方案已产出，包含 ${plan.tasks.length} 个任务。请确认是否开始执行。`,
    mode: "questions",
    questions: [{
      id: "plan_confirm",
      header: "方案确认",
      question: "是否批准该方案并开始执行？",
      kind: "choice",
      allowOther: true,
      required: true,
      defaultValue: "批准并开始执行",
      options: [
        { label: "批准并开始执行", description: "按当前方案进入任务执行阶段" },
        { label: "按补充意见调整方案", description: "填写修改意见，由分析者修订方案后再次确认" },
        { label: "取消 Ensemble", description: "终止本次 Ensemble 运行" },
      ],
    }],
  };
}

export function parsePlanConfirmDecision(decision: unknown): { action: "approve" } | { action: "revise"; feedback: string } | { action: "cancel" } {
  const envelope = typeof decision === "object" && decision !== null ? decision as { approved?: boolean; value?: unknown } : undefined;
  if (envelope?.approved === false) return { action: "cancel" };
  const raw = envelope && typeof envelope.value === "object" && envelope.value !== null ? envelope.value : decision;
  const answer = typeof raw === "object" && raw !== null ? raw as { answers?: Record<string, { selected?: string[]; otherText?: string; text?: string }>; status?: string } : undefined;
  if (answer?.status === "skipped") return { action: "approve" };
  const field = answer?.answers?.plan_confirm;
  const selected = field?.selected?.[0] ?? (typeof decision === "string" ? decision : "");
  const other = field?.otherText?.trim() || field?.text?.trim() || "";
  if (selected === "取消 Ensemble" || selected === "取消协作") return { action: "cancel" };
  if (selected === "按补充意见调整方案" || (other && selected !== "批准并开始执行")) {
    return { action: "revise", feedback: other || "请重新审视并优化方案" };
  }
  if (other && selected === "批准并开始执行") return { action: "approve" };
  return { action: "approve" };
}

export function planRevisionPrompt(feedback: string): string {
  return [
    "用户已审阅你产出的落地方案，并提出以下补充意见：",
    feedback,
    "请基于当前会话上下文修订方案，输出完整修订后的 PlanBundle JSON（保持 schema 不变，覆盖所有 tasks 与 spec_markdown，不要只输出差异）。",
  ].join("\n");
}

export async function runPlanConfirmLoop(deps: {
  run: CollabRunRecord;
  throwIfCancelled: () => void;
  setWaiting: (requestId: string) => void;
  clearWaiting: (requestId: string) => void;
  requestDecision: (requestId: string, detail: NormalizedQuestionDetail) => Promise<unknown>;
  revise: (feedback: string) => Promise<void>;
}): Promise<"approved" | "cancelled"> {
  for (let round = 0; round < 3; round++) {
    deps.throwIfCancelled();
    const requestId = `plan-confirm:${deps.run.id}:${round}`;
    deps.setWaiting(requestId);
    let decision: unknown;
    try {
      decision = await deps.requestDecision(requestId, buildPlanConfirmQuestion(deps.run.plan!));
    } finally {
      deps.clearWaiting(requestId);
    }
    deps.throwIfCancelled();
    const parsed = parsePlanConfirmDecision(decision);
    if (parsed.action === "approve") return "approved";
    if (parsed.action === "cancel") return "cancelled";
    await deps.revise(parsed.feedback);
  }
  return "approved";
}
