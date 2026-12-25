import type { DiscoveredSkill } from "../types.js";

export interface SlashEntry {
  id: string;
  kind: "builtin" | "skill";
  command: string;
  label: string;
  hint?: string;
  requiresThread?: boolean;
  payload:
    | { type: "compact" } | { type: "handoff" } | { type: "fork" } | { type: "export" }
    | { type: "mode"; mode: "code" | "fusion" | "collab" } | { type: "perm"; mode: "ask" | "auto" }
    | { type: "new" } | { type: "clear" }
    | { type: "fill"; text: string };
}

const REVIEW_PROMPT = "请审查当前工作区的全部改动：逐文件检查正确性、边界条件、并发与错误处理，列出必须修复的问题与可选建议。";

function builtinEntries(): SlashEntry[] {
  return [
    { id: "builtin:clear", kind: "builtin", command: "/clear", label: "清空上下文开启新会话", hint: "保留当前工作区，开启全新对话", payload: { type: "clear" } },
    { id: "builtin:compact", kind: "builtin", command: "/compact", label: "压缩当前上下文", hint: "通过引擎原生压缩整理当前上下文", requiresThread: true, payload: { type: "compact" } },
    { id: "builtin:handoff", kind: "builtin", command: "/handoff", label: "总结并交接至新会话", hint: "由原模型生成交接摘要并开启干净的新会话", requiresThread: true, payload: { type: "handoff" } },
    { id: "builtin:fork", kind: "builtin", command: "/fork", label: "分叉当前会话", hint: "复制历史创建分支会话", requiresThread: true, payload: { type: "fork" } },
    { id: "builtin:export", kind: "builtin", command: "/export", label: "导出当前会话 Markdown", hint: "下载脱敏后的对话记录", requiresThread: true, payload: { type: "export" } },
    { id: "builtin:review", kind: "builtin", command: "/review", label: "审查工作区改动", hint: "填充逐文件审查指令", payload: { type: "fill", text: REVIEW_PROMPT } },
    { id: "builtin:fusion", kind: "builtin", command: "/fusion", label: "切换 Tandem 模式（Lead + Sidekick）", hint: "主控规划 + 副手执行", payload: { type: "mode", mode: "fusion" } },
    { id: "builtin:ensemble", kind: "builtin", command: "/ensemble", label: "切换 Ensemble 模式（四角色）", hint: "方案确认 → 执行审查 → 终审交付", payload: { type: "mode", mode: "collab" } },
    { id: "builtin:mode-code", kind: "builtin", command: "/mode code", label: "切换编码模式", payload: { type: "mode", mode: "code" } },
    { id: "builtin:mode-fusion", kind: "builtin", command: "/mode fusion", label: "切换 Tandem 模式", payload: { type: "mode", mode: "fusion" } },
    { id: "builtin:mode-collab", kind: "builtin", command: "/mode collab", label: "切换 Ensemble 模式", payload: { type: "mode", mode: "collab" } },
    { id: "builtin:perm-ask", kind: "builtin", command: "/perm ask", label: "权限：询问", payload: { type: "perm", mode: "ask" } },
    { id: "builtin:perm-auto", kind: "builtin", command: "/perm auto", label: "权限：自动", payload: { type: "perm", mode: "auto" } },
    { id: "builtin:new", kind: "builtin", command: "/new", label: "新建会话", payload: { type: "new" } },
  ];
}

export function buildSlashEntries(query: string, skills: DiscoveredSkill[], hasThread: boolean): SlashEntry[] {
  const entries: SlashEntry[] = [
    ...builtinEntries(),
    ...skills.map((skill): SlashEntry => ({
      id: `skill:${skill.name}`, kind: "skill", command: `/${skill.name}`, label: skill.name,
      hint: skill.origin === "magpie"
        ? (skill.description ? `Magpie · ${skill.description}` : "Magpie 技能")
        : (skill.description || (skill.source === "global" ? "全局技能" : "项目技能")),
      payload: { type: "fill", text: `[技能: ${skill.name}]\n${skill.body}` },
    })),
  ].filter((entry) => !entry.requiresThread || hasThread);
  const q = query.trim().toLowerCase().replace(/^\//, "");
  if (!q) return entries;
  return entries.filter((entry) => {
    const command = entry.command.slice(1).toLowerCase();
    return command.includes(q) || entry.label.toLowerCase().includes(q) || command.split(/\s+/).some((part) => part.startsWith(q));
  });
}
