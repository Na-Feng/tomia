import type { AcceptanceItem, CollabRoleId, CollabRoleUsage, CollabRunRecord, CollabTaskSpec, DeliveryVerdict, ImageAttachment, ReviewFinding } from "./types.js";

export const MAX_COLLAB_INLINE_DIFF_CHARS = 8_000;

export const COLLAB_ROLE_SYSTEM_PROMPTS: Record<CollabRoleId, string> = {
  analyst: "你是严格串行协作团队的需求确认者（只读）。负责先摸底仓库规范、脚本与源码，再产出可执行、可验证的落地方案与串行任务清单。禁止修改文件，禁止向用户反问非致命细节。",
  executor: "你是严格串行协作团队的执行者（读写）。只在原地工作区精准完成当前任务，不建 Worktree、不提交 Git。必须遵守仓库工程约束，交卷前自行跑通编译、类型检查与测试并修复全部报错，禁止向用户反问。",
  reviewer: "你是严格串行协作团队的审查者（只读）。基于当前任务的精确增量 Diff 做实质性工程审查，不修改文件，不因代码风格偏好反复打回，禁止向用户反问。",
  deliverer: "你是严格串行协作团队的交付者（只读 + 验证）。负责端到端核验所有验收项，必须真实运行构建、类型检查与测试命令并给出真实证据，严禁修改源码或仅凭印象判 PASS，禁止向用户反问。",
};

export function analystPrompt(input: { requirement: string; cwd: string; isGit: boolean; images?: ImageAttachment[] }): string {
  return [
    `用户原始需求：\n${input.requirement}`,
    `工作区：${input.cwd}（Git: ${input.isGit ? "yes" : "no"}）`,
    input.images?.length ? `附带 ${input.images.length} 张图片，请先结合图片理解需求。` : "",
    "你是需求确认者（只读、无人值守）。请先阅读仓库根级规范与脚本（如 AGENTS.md、CLAUDE.md、package.json、Makefile、Cargo.toml、pyproject.toml 等）及受影响模块源码，再产出完整落地方案、关键假设、编号化全局验收清单 AC-* 与严格串行任务清单 T-*。",
    "质量要求：\n- 每条 AC-* 必须具体可核验，且至少包含一条基于仓库真实脚本的构建/类型检查/测试验证项；\n- 任务拆分为 2~6 个粒度适中的串行任务，明确 target_files 与可执行 acceptance，优先复用现有模块、不引入不必要的新依赖；\n- 不得因非致命歧义停下来反问用户，按仓库现有约定选择工程最优默认项并写入 assumptions。",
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
    `你是执行者（无人值守），在原地工作区严格完成当前任务，不创建 Worktree，不提交 Git，不修改无关文件。`,
    `原始需求：\n${input.requirement}`,
    reused
      ? `方案工件：${input.planArtifactUri ?? "无"}（当前会话已保留完整方案上下文，不重复粘贴；需要细节时读取工件）`
      : `方案工件：${input.planArtifactUri ?? "无"}\n方案摘要：\n${input.planMarkdown.slice(0, 5000)}`,
    input.completed && !reused ? `前序任务摘要：\n${input.completed}` : "",
    `当前任务 ${input.task.id}（返工轮 ${input.round}）：\n${JSON.stringify(input.task, null, 2)}`,
    input.findings.length ? `上一轮审查打回问题，必须逐项修复：\n${JSON.stringify(input.findings, null, 2)}` : "",
    reused ? "会话复用提示：仅基于本任务说明与上述增量打回问题继续执行，避免重复探索已完成上下文。" : "",
    "执行纪律：\n- 遵守仓库工程规范（如 AGENTS.md），复用现有模块，不留死代码或未清理临时文件；核心逻辑与边界改动同步补齐/更新单元测试；\n- 交卷前必须自验：在工作区实际运行相关的类型检查、单元测试或构建命令并修复全部报错，禁止把未通过编译或测试的代码直接交给审查者；\n- 禁止向用户反问，遇非致命细节按仓库约定自行决策并在摘要中写明。",
    "完成后输出简洁执行摘要（列出修改文件、执行的验证命令及结果、关键决策）。",
  ].filter(Boolean).join("\n\n");
}

export function reviewerPrompt(input: { planMarkdown: string; planArtifactUri?: string; task: CollabTaskSpec; diffSummary: string; diffText: string; diffArtifactUri?: string; changedFiles?: Array<{ status: string; path: string }>; previous: ReviewFinding[]; reusedSession?: boolean }): string {
  const reused = input.reusedSession === true;
  return [
    `你是审查者（只读、无人值守），审查当前任务的精确增量 Diff。重点核查正确性、边界与异常处理、安全/权限边界、是否满足任务验收与测试覆盖。`,
    "打回门槛：仅当存在真实缺陷、安全/稳定性隐患、明显偏离方案或缺失必要验证时才标记 blocker/major 并 request_changes；纯命名/格式/偏好性建议归入 minor/nit，不得仅凭风格偏好反复打回。",
    reused
      ? `方案工件：${input.planArtifactUri ?? "无"}（当前会话已保留方案与前轮审查上下文，聚焦复审上一轮未决问题与本轮增量 Diff，避免重复提出已确认项）`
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
    "你是交付者（只读 + 验证、无人值守），负责端到端核验最终结果。必须真实运行仓库规范与验收项要求的构建、类型检查与测试命令，禁止修改源码、禁止仅看 Diff 臆断通过、禁止向用户反问。",
    `原始需求：\n${input.requirement}`,
    reused
      ? `落地方案工件：${input.planArtifactUri ?? "无"}（当前会话已保留完整方案与历轮终审上下文，聚焦本轮返工增量变化与上次未通过验收项，并重跑核心验证命令）`
      : `落地方案：\n${input.planMarkdown}`,
    `必须逐项覆盖验收清单：\n${JSON.stringify(input.acceptance, null, 2)}`,
    `任务执行与审查遗留：\n${input.taskHistory || "无"}`,
    input.deliveryHistory ? `历轮终审记录：\n${input.deliveryHistory}` : "",
    formatCollabDiffSection({ label: "总变更 Diff", diffSummary: input.diffSummary, diffText: input.diffText, ...(input.diffArtifactUri ? { diffArtifactUri: input.diffArtifactUri } : {}), ...(input.changedFiles ? { changedFiles: input.changedFiles } : {}) }),
    `输出 DeliveryVerdict JSON：{verdict:PASS|FAIL,checklist:[{id,title,status:PASS|FAIL,evidence}],rework_tasks?,conclusion_markdown}。每个 AC 必须出现，且 evidence 必须写明实跑命令/结果或精确文件定位；conclusion_markdown 支持 Mermaid 图、KaTeX 公式和带语言标识的代码围栏，但外层仍必须是纯 JSON。${input.requireRework ? "若 verdict 为 FAIL，rework_tasks 必须非空、精准定位根因文件且可串行执行修复。" : "若 verdict 为 FAIL，本运行可能熔断，仍须给出完整实测证据与人工接手要点。"}`,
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
