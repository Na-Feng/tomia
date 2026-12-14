import type { AcceptanceItem, CollabRoleId, CollabRoleUsage, CollabRunRecord, CollabTaskSpec, DeliveryVerdict, ImageAttachment, ReviewFinding } from "./types.js";

export const MAX_COLLAB_INLINE_DIFF_CHARS = 8_000;

export function analystPrompt(input: { requirement: string; cwd: string; isGit: boolean; images?: ImageAttachment[] }): string {
  return [
    `用户原始需求：\n${input.requirement}`,
    `工作区：${input.cwd}（Git: ${input.isGit ? "yes" : "no"}）`,
    input.images?.length ? `附带 ${input.images.length} 张图片，请先结合图片理解需求。` : "",
    "你是需求确认者。探索代码库后产出完整落地方案、关键假设、编号化全局验收清单 AC-* 与严格串行任务清单 T-*。",
    "不得因非致命歧义停下来反问用户；按仓库现有约定选择工程最优默认项，并写入 assumptions。",
    "最终只输出符合 PlanBundle 的 JSON：{spec_markdown,assumptions,acceptance_criteria:[{id,title,verification}],tasks:[{id,title,goal,acceptance,target_files}]}。spec_markdown 支持 Mermaid 图、KaTeX 公式和带语言标识的代码围栏，但外层仍必须是纯 JSON。",
  ].filter(Boolean).join("\n\n");
}

export function formatCollabDiffSection(input: { label: string; diffSummary: string; diffText: string; diffArtifactUri?: string; changedFiles?: Array<{ status: string; path: string }> }): string {
  if (input.diffText.length <= MAX_COLLAB_INLINE_DIFF_CHARS) {
    return [
      `${input.label}摘要：${input.diffSummary}`,
      input.diffArtifactUri ? `Diff 工件：${input.diffArtifactUri}` : "",
      `Unified Diff：\n${input.diffText}`,
    ].filter(Boolean).join("\n");
  }
  const files = input.changedFiles ?? [];
  const lines = files.slice(0, 30).map((file) => `- ${file.status} ${file.path}`);
  if (files.length > 30) lines.push(`- … 另有 ${files.length - 30} 个文件`);
  return [
    `${input.label}摘要：${input.diffSummary}`,
    lines.length ? `变更文件：\n${lines.join("\n")}` : "",
    `完整 Diff 已落盘工件（共 ${input.diffText.length} 字符）：${input.diffArtifactUri ?? "未提供"}，请按需使用工作区 Read/Grep 或 artifact_get 工具分段查阅`,
  ].filter(Boolean).join("\n");
}

export function executorPrompt(input: { requirement: string; planMarkdown: string; planArtifactUri?: string; task: CollabTaskSpec; completed: string; findings: ReviewFinding[]; round: number; reusedSession?: boolean }): string {
  const reused = input.reusedSession === true;
  return [
    `你是执行者，在原地工作区严格完成当前任务，不创建 Worktree，不提交 Git。`,
    `原始需求：\n${input.requirement}`,
    reused
      ? `方案工件：${input.planArtifactUri ?? "无"}（当前会话已保留完整方案上下文，不重复粘贴；需要细节时读取工件）`
      : `方案工件：${input.planArtifactUri ?? "无"}\n方案摘要：\n${input.planMarkdown.slice(0, 5000)}`,
    input.completed && !reused ? `前序任务摘要：\n${input.completed}` : "",
    `当前任务 ${input.task.id}（返工轮 ${input.round}）：\n${JSON.stringify(input.task, null, 2)}`,
    input.findings.length ? `上一轮审查打回问题，必须逐项修复：\n${JSON.stringify(input.findings, null, 2)}` : "",
    reused ? "会话复用提示：仅基于本任务说明与上述增量打回问题继续执行，避免重复探索已完成上下文。" : "",
    "完成后输出简洁执行摘要。",
  ].filter(Boolean).join("\n\n");
}

export function reviewerPrompt(input: { planMarkdown: string; planArtifactUri?: string; task: CollabTaskSpec; diffSummary: string; diffText: string; diffArtifactUri?: string; changedFiles?: Array<{ status: string; path: string }>; previous: ReviewFinding[]; reusedSession?: boolean }): string {
  const reused = input.reusedSession === true;
  return [
    `你是审查者，只读审查当前任务的精确增量 Diff。只报告真实问题，blocker/major 才会打回。`,
    reused
      ? `方案工件：${input.planArtifactUri ?? "无"}（当前会话已保留方案与前轮审查上下文，聚焦复审上一轮未决问题与本轮增量 Diff）`
      : `方案约束摘要：\n${input.planMarkdown.slice(0, 3000)}`,
    `任务：\n${JSON.stringify(input.task, null, 2)}`,
    formatCollabDiffSection({ label: "任务增量 Diff", diffSummary: input.diffSummary, diffText: input.diffText, ...(input.diffArtifactUri ? { diffArtifactUri: input.diffArtifactUri } : {}), ...(input.changedFiles ? { changedFiles: input.changedFiles } : {}) }),
    input.previous.length ? `上一轮未解决问题：\n${JSON.stringify(input.previous, null, 2)}` : "",
    "最终只输出 ReviewVerdict JSON：{verdict:approve|request_changes,summary,findings:[{severity,file,line,title,detail,suggestion,previous_id?}]}。",
  ].filter(Boolean).join("\n\n");
}

export function delivererPrompt(input: { requirement: string; planMarkdown: string; planArtifactUri?: string; acceptance: AcceptanceItem[]; taskHistory: string; deliveryHistory: string; diffSummary: string; diffText: string; diffArtifactUri?: string; changedFiles?: Array<{ status: string; path: string }>; requireRework: boolean; reusedSession?: boolean }): string {
  const reused = input.reusedSession === true;
  return [
    "你是交付者，只读核验端到端结果；允许运行构建、类型检查、测试等验证命令，但禁止修改文件。",
    `原始需求：\n${input.requirement}`,
    reused
      ? `落地方案工件：${input.planArtifactUri ?? "无"}（当前会话已保留完整方案与历轮终审上下文，聚焦本轮返工增量变化与上次未通过验收项）`
      : `落地方案：\n${input.planMarkdown}`,
    `必须逐项覆盖验收清单：\n${JSON.stringify(input.acceptance, null, 2)}`,
    `任务执行与审查遗留：\n${input.taskHistory || "无"}`,
    input.deliveryHistory ? `历轮终审记录：\n${input.deliveryHistory}` : "",
    formatCollabDiffSection({ label: "总变更 Diff", diffSummary: input.diffSummary, diffText: input.diffText, ...(input.diffArtifactUri ? { diffArtifactUri: input.diffArtifactUri } : {}), ...(input.changedFiles ? { changedFiles: input.changedFiles } : {}) }),
    `输出 DeliveryVerdict JSON：{verdict:PASS|FAIL,checklist:[{id,title,status:PASS|FAIL,evidence}],rework_tasks?,conclusion_markdown}。每个 AC 必须出现且证据具体。conclusion_markdown 支持 Mermaid 图、KaTeX 公式和带语言标识的代码围栏，但外层仍必须是纯 JSON。${input.requireRework ? "若 verdict 为 FAIL，rework_tasks 必须非空且是可串行执行修复任务。" : "若 verdict 为 FAIL，本运行可能熔断，仍须给出完整证据。"}`,
  ].filter(Boolean).join("\n\n");
}


export function reusableCollabSessionRef(run: CollabRunRecord, role: "executor" | "reviewer" | "deliverer", task?: CollabRunRecord["tasks"][number]): string | undefined {
  const ref = role === "executor"
    ? task?.executor_session_ref ?? run.role_session_refs?.executor
    : role === "reviewer"
      ? task?.reviewer_session_ref
      : run.role_session_refs?.deliverer;
  if (!ref) return undefined;
  const usage = run.role_usage[role];
  if (usage.context_tokens === undefined || !usage.context_window || usage.context_window <= 0 || usage.context_tokens / usage.context_window < 0.7) return ref;
  delete usage.context_tokens;
  if (role === "executor") {
    if (task) task.executor_session_ref = undefined;
    if (run.role_session_refs) delete run.role_session_refs.executor;
  } else if (role === "reviewer") {
    if (task) task.reviewer_session_ref = undefined;
  } else if (run.role_session_refs) delete run.role_session_refs.deliverer;
  return undefined;
}

export function resolveRoleTurnText(text: string | ((resumed: boolean) => string), resumed: boolean): string {
  return typeof text === "function" ? text(resumed) : text;
}

export function composeRoleSystemPrompt(basePrompt: string, instructions?: string): string {
  const extra = instructions?.trim();
  if (!extra) return basePrompt;
  return [
    basePrompt,
    `## 角色附加约束\n${extra}`,
    "以上附加约束仅用于细化本角色工作要求；不得覆盖角色只读/写入权限边界、串行协作流程或强制 JSON 输出格式。",
  ].filter(Boolean).join("\n\n");
}

export function correctionPrompt(error: string): string {
  return `上一次输出的结构化 JSON 未通过 Schema 校验：\n${error}\n\n不要解释，不要 Markdown 围栏，只输出一个完全匹配原 Schema 的有效 JSON 对象。`;
}

export function passReport(run: CollabRunRecord, verdict: DeliveryVerdict, changed: string): string {
  return [
    "# 终审通过交付报告",
    `运行：${run.id}，终审第 ${run.delivery_round} 轮，自动返工 ${run.rework_round}/${run.config_snapshot.max_delivery_rounds} 轮。`,
    "## 验收矩阵",
    ...verdict.checklist.map((item) => `- [x] ${item.id} ${item.title}：${item.evidence}`),
    "## 变更摘要",
    changed,
    "## 角色用量",
    usageTable(run.role_usage),
    "## 终审结论",
    verdict.conclusion_markdown,
  ].join("\n\n");
}

export function failReport(run: CollabRunRecord, verdict: DeliveryVerdict, changed: string): string {
  const history = run.delivery_history.map((round) => `- 第 ${round.round} 轮：${round.verdict.verdict}，${round.verdict.conclusion_markdown.split("\n")[0] ?? ""}`).join("\n");
  return [
    "# 终审未通过报告",
    `运行：${run.id}，已完成 ${run.rework_round}/${run.config_snapshot.max_delivery_rounds} 轮自动返工，触发熔断。`,
    "## 最终验收矩阵",
    ...verdict.checklist.map((item) => `- [${item.status === "PASS" ? "x" : " "}] ${item.id} ${item.title}：${item.status}，${item.evidence}`),
    "## 历轮返工轨迹",
    history || "无",
    "## 任务与审查遗留",
    taskHistory(run) || "无",
    "## 当前工作区变更",
    changed,
    "## 人工接手建议",
    "请优先处理上述 FAIL 验收项与审查遗留问题；可切回「编码」模式在当前工作区原地继续修复。",
    "## 角色用量",
    usageTable(run.role_usage),
    "## 终审结论",
    verdict.conclusion_markdown,
  ].join("\n\n");
}

export function taskHistory(run: CollabRunRecord): string {
  return run.tasks.map((task) => {
    const unsolved = task.unsolved_findings?.length ? `；未决：${JSON.stringify(task.unsolved_findings)}` : "";
    return `- ${task.spec.id}(${task.status}, round ${task.round}): ${task.summary ?? "未执行"}${unsolved}`;
  }).join("\n");
}

function usageTable(usage: Record<CollabRoleId, CollabRoleUsage>): string {
  const rows = Object.entries(usage).map(([role, item]) => `| ${role} | ${item.turns} | ${item.input_tokens} | ${item.output_tokens} | $${item.cost_usd.toFixed(6)} | ${item.duration_ms}ms |`);
  const total = Object.values(usage).reduce((sum, item) => ({
    turns: sum.turns + item.turns, input_tokens: sum.input_tokens + item.input_tokens,
    output_tokens: sum.output_tokens + item.output_tokens, cost_usd: sum.cost_usd + item.cost_usd, duration_ms: sum.duration_ms + item.duration_ms,
  }), { turns: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, duration_ms: 0 });
  return ["| 角色 | 回合 | 输入 tokens | 输出 tokens | 成本 | 净耗时 |", "|---|---:|---:|---:|---:|---:|", ...rows, `| 总计 | ${total.turns} | ${total.input_tokens} | ${total.output_tokens} | $${total.cost_usd.toFixed(6)} | ${total.duration_ms}ms |`].join("\n");
}
