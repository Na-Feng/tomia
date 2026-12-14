import type { AssistantAvatar, FusionActorUsage, ThreadItemRecord } from "../types.js";

export interface AssistantRunView {
  runId: string;
  dispatchId: string;
  assistantId: string;
  name: string;
  avatar: AssistantAvatar;
  status: string;
  text: string;
  error?: string;
  task?: string;
  delegatedBy?: string;
  completed: boolean;
  startedAt: string;
  changedFiles: string[];
  usage?: FusionActorUsage;
  toolItems: ThreadItemRecord[];
}

export interface AssistantStatusMeta { label: string; tone: "running" | "waiting" | "error" | "done" | "idle"; spinning: boolean }

const STATUS_META: Record<string, AssistantStatusMeta> = {
  queued: { label: "排队中", tone: "idle", spinning: false },
  starting: { label: "启动中", tone: "running", spinning: true },
  thinking: { label: "思考中", tone: "running", spinning: true },
  running_tool: { label: "执行中", tone: "running", spinning: true },
  generating: { label: "生成中", tone: "running", spinning: true },
  waiting_approval: { label: "等待审批", tone: "waiting", spinning: false },
  waiting_input: { label: "等待回答", tone: "waiting", spinning: false },
  done: { label: "已完成", tone: "done", spinning: false },
  error: { label: "失败", tone: "error", spinning: false },
  interrupted: { label: "已中断", tone: "idle", spinning: false },
  skipped: { label: "已跳过", tone: "idle", spinning: false },
};

export function assistantStatusMeta(status: string): AssistantStatusMeta {
  return STATUS_META[status] ?? { label: status, tone: "idle", spinning: false };
}

export function isActiveAssistantStatus(status: string): boolean {
  return ["queued", "starting", "thinking", "running_tool", "generating", "waiting_approval", "waiting_input"].includes(status);
}

function actorOf(item: ThreadItemRecord): { assistant_id?: string; run_id?: string; dispatch_id?: string; name?: string; avatar?: AssistantAvatar } | undefined {
  const actor = item.data.actor;
  return actor && typeof actor === "object" ? actor as { assistant_id?: string; run_id?: string; dispatch_id?: string; name?: string; avatar?: AssistantAvatar } : undefined;
}

export function groupAssistantRuns(items: ThreadItemRecord[]): AssistantRunView[] {
  const runs = new Map<string, AssistantRunView>();
  for (const item of items) {
    const actor = actorOf(item);
    if (!actor?.run_id || !actor.assistant_id) continue;
    let run = runs.get(actor.run_id);
    if (!run) {
      run = {
        runId: actor.run_id, dispatchId: actor.dispatch_id ?? "", assistantId: actor.assistant_id,
        name: actor.name ?? "助手", avatar: actor.avatar ?? { kind: "emoji", value: "🤖", tone: "slate" },
        status: "queued", text: "", completed: false, startedAt: item.created_at, changedFiles: [], toolItems: [],
      };
      runs.set(actor.run_id, run);
    }
    if (item.kind === "assistant") {
      run.text = String(item.data.text ?? "");
      run.completed = item.data.completed === true;
      run.error = typeof item.data.error === "string" ? item.data.error : undefined;
      if (typeof item.data.task === "string") run.task = item.data.task;
      if (typeof item.data.delegated_by === "string") run.delegatedBy = item.data.delegated_by;
      if (typeof item.data.status === "string") run.status = item.data.status;
      else if (run.completed) run.status = "done";
      if (item.data.usage && typeof item.data.usage === "object") run.usage = item.data.usage as FusionActorUsage;
      if (Array.isArray(item.data.changed_files)) run.changedFiles = (item.data.changed_files as Array<{ path: string }>).map((file) => file.path);
    } else if (item.kind === "tool") {
      run.toolItems.push(item);
      if (isActiveAssistantStatus(run.status)) run.status = "running_tool";
    }
  }
  const list = [...runs.values()];
  return list;
}

export function assistantRunCurrentAction(run: AssistantRunView): string {
  if (run.status === "running_tool") {
    const running = [...run.toolItems].reverse().find((item) => item.data.status === "running");
    const name = running ? String(running.data.name ?? "") : "";
    return name ? `正在执行 ${name}` : "正在执行工具";
  }
  return assistantStatusMeta(run.status).label;
}

export function activeAssistantRuns(runs: AssistantRunView[]): AssistantRunView[] {
  return runs.filter((run) => isActiveAssistantStatus(run.status));
}

export function assistantWorkLabel(runs: AssistantRunView[]): string | undefined {
  const active = activeAssistantRuns(runs);
  if (active.length === 0) return undefined;
  if (active.length === 1) return `${active[0]!.name}工作中…`;
  return `${active.length} 个助手工作中…`;
}
