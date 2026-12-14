import { useCallback, useMemo, useRef, useState } from "react";
import type { TaskBrief } from "../../types";
import {
  IconAdd, IconCheck, IconFailed, IconRefresh, IconEdit, IconWorkflow, IconSpinner, IconTrash, IconWarning,
} from "../icons";
import { computeDagLayout, findScopeOverlapPairs } from "../pipelineLayout";
import { shallowEqual, store, useWorkbenchSelector } from "../store";
import { Dialog, Tooltip } from "./Overlay";
import { MascotEmpty } from "./TomiaMascot";
import { illustration } from "../mascotAssets";

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}

function briefText(linesValue: string[]): string {
  return linesValue.join("\n");
}

function emptyBrief(id: string): TaskBrief {
  return { id, title: "", goal: "", acceptance: [], scope: { paths: [] }, non_goals: [], depends_on: [], priority: 100 };
}

function taskKey(task: TaskBrief): string {
  return task.id;
}

function validationMessages(tasks: TaskBrief[], cycleIds: string[], missing: Array<{ taskId: string; missing: string }>): string[] {
  const errors: string[] = [];
  if (tasks.length === 0) errors.push("尚未选择任何任务");
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const task of tasks) {
    if (seen.has(task.id)) duplicates.add(task.id);
    seen.add(task.id);
  }
  if (duplicates.size > 0) errors.push(`任务 ID 重复：${[...duplicates].join("、")}`);
  if (cycleIds.length > 0) errors.push(`检测到依赖环：${cycleIds.join("、")}`);
  if (missing.length > 0) errors.push(`缺失上游依赖：${missing.map((item) => `${item.taskId} -> ${item.missing}`).join("、")}`);
  return errors;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium text-[var(--muted)]">{label}</span>
      {children}
    </label>
  );
}

function inputClass(): string {
  return "w-full rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2.5 py-2 text-ui text-[var(--text)] focus:border-[var(--border-strong)] focus:outline-none";
}

export function PipelineLaunchView() {
  const state = useWorkbenchSelector((s) => ({
    pipelineStatus: s.pipelineStatus,
    pipelineTasks: s.pipelineTasks,
    pipelineConfig: s.pipelineConfig,
    planningActive: s.planningActive,
    plannedDraftTasks: s.plannedDraftTasks,
    project: s.project,
  }), shallowEqual);
  const [mode, setMode] = useState<"tasks" | "plan">("tasks");
  const [requirement, setRequirement] = useState("");
  const [draftSource, setDraftSource] = useState<TaskBrief[] | null>(state.plannedDraftTasks);
  const [draftTasks, setDraftTasks] = useState<TaskBrief[] | null>(state.plannedDraftTasks ? structuredClone(state.plannedDraftTasks) : null);
  const [selectedOff, setSelectedOff] = useState<Record<string, boolean>>({});
  const [editingTask, setEditingTask] = useState<TaskBrief | null>(null);
  const [editingOriginalId, setEditingOriginalId] = useState<string | null>(null);
  const [branchInput, setBranchInput] = useState("");
  const [saveToDisk, setSaveToDisk] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const loadOnceRef = useRef(false);

  const rootRef = useCallback((node: HTMLDivElement | null) => {
    if (!node || loadOnceRef.current) return;
    loadOnceRef.current = true;
    if (store.getSnapshot().pipelineStatus === null) void store.loadPipelineLaunchData();
  }, []);

  if (state.plannedDraftTasks !== draftSource) {
    setDraftSource(state.plannedDraftTasks);
    setDraftTasks(state.plannedDraftTasks ? structuredClone(state.plannedDraftTasks) : null);
  }

  const status = state.pipelineStatus;
  const libraryTasks = useMemo(() => (state.pipelineTasks?.tasks ?? []).map((item) => item.brief), [state.pipelineTasks]);
  const sourceTasks = mode === "plan" ? draftTasks ?? [] : libraryTasks;
  const selectedTasks = sourceTasks.filter((task) => selectedOff[taskKey(task)] !== true);
  const layout = useMemo(() => computeDagLayout(selectedTasks.map((task) => ({
    id: task.id,
    briefId: task.id,
    depends_on: task.depends_on,
    ...(task.priority !== undefined ? { priority: task.priority } : {}),
  }))), [selectedTasks]);
  const overlaps = useMemo(() => findScopeOverlapPairs(selectedTasks), [selectedTasks]);
  const errors = validationMessages(selectedTasks, layout.cycleIds, layout.missingDeps);
  const canLaunch = errors.length === 0 && busy === null;

  async function runAction(key: string, action: () => Promise<void>) {
    setBusy(key);
    setError(null);
    setMessage(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  function toggleTask(id: string) {
    setSelectedOff((current) => ({ ...current, [id]: current[id] !== true }));
  }

  function openEditor(task?: TaskBrief) {
    const base = task ? structuredClone(task) : emptyBrief(`T-${String(sourceTasks.length + 1).padStart(2, "0")}`);
    setEditingOriginalId(task?.id ?? null);
    setEditingTask(base);
  }

  function patchEditing(patch: Partial<TaskBrief>) {
    setEditingTask((current) => current ? { ...current, ...patch } : current);
  }

  async function saveEditor() {
    if (!editingTask) return;
    const nextTask = { ...editingTask, id: editingTask.id.trim(), title: editingTask.title.trim() };
    const currentList = sourceTasks.map((task) => structuredClone(task));
    const index = editingOriginalId ? currentList.findIndex((task) => task.id === editingOriginalId) : -1;
    if (index >= 0) currentList[index] = nextTask;
    else currentList.push(nextTask);
    if (mode === "plan") {
      setDraftTasks(currentList);
      setMessage("草稿任务已更新");
    } else {
      await runAction("save-task", async () => {
        await store.savePipelineTasks(currentList, false);
        setMessage("任务书已保存");
      });
    }
    setEditingTask(null);
    setEditingOriginalId(null);
  }

  async function deleteTask(id: string) {
    await runAction(`delete-${id}`, async () => {
      await store.deletePipelineTask(id);
      setMessage(`已删除 ${id}`);
    });
  }

  async function saveDraftToLibrary() {
    if (!draftTasks) return;
    await runAction("save-draft", async () => {
      await store.savePipelineTasks(draftTasks, false);
      setMessage("草稿已保存至任务库");
    });
  }

  async function launch() {
    await runAction("launch", async () => {
      await store.createRun({
        tasks: selectedTasks,
        save_to_disk: saveToDisk,
        ...(branchInput.trim() ? { integration_branch: branchInput.trim() } : {}),
      });
    });
  }

  if (!status) {
    return <div ref={rootRef} className="flex flex-1 items-center justify-center text-ui text-[var(--muted)]">正在读取流水线状态...</div>;
  }

  if (!status.initialized) {
    return (
      <div ref={rootRef} className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto bg-[var(--bg)] px-4 py-8">
        <div className="w-full max-w-2xl rounded-2xl border border-[var(--border)] bg-[var(--panel)] p-6 space-y-4 surface-card">
          <div className="flex items-start gap-3">
            <img src={illustration("scene-pipeline")} width={88} height={88} alt="" className="shrink-0 size-16 sm:size-[88px]" />
            <div className="min-w-0">
              <h1 className="text-lg font-semibold">初始化流水线配置</h1>
              <p className="mt-1 text-ui text-[var(--muted)]">当前项目尚未初始化 <code className="font-mono text-xs">.tomia/pipeline.yaml</code>。</p>
              <p className="mt-1 truncate font-mono text-xs text-[var(--muted)]">{status.project_root}</p>
            </div>
          </div>
          {!status.is_git && (
            <div className="flex items-start gap-2 rounded-xl bg-[var(--warn-soft)] p-3 text-ui text-[var(--warn)]">
              <IconWarning size={16} className="mt-0.5 shrink-0" />
              <span>流水线依赖 Git 仓库创建隔离 Worktree。请先在项目目录初始化 Git 并提交基线代码。</span>
            </div>
          )}
          {error && <div className="rounded-xl bg-[var(--err-soft)] p-3 text-ui text-[var(--err)]">{error}</div>}
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" onClick={() => store.openSettings("pipeline")} className="h-9 rounded-lg border border-[var(--border)] px-3 text-ui font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
              配置角色与门禁
            </button>
            <button type="button" disabled={busy !== null} onClick={() => void runAction("init", async () => { await store.initPipeline(); })} className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-ui font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer disabled:opacity-45">
              {busy === "init" ? <IconSpinner size={14} className="animate-spin" /> : <IconCheck size={14} />}
              <span>一键初始化流水线配置</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="min-h-0 flex-1 overflow-y-auto bg-[var(--bg)]">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 px-4 py-4 md:px-6">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--border)] bg-[var(--panel)] p-2.5 surface-card">
          <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] p-0.5">
            {(["tasks", "plan"] as const).map((item) => (
              <button key={item} type="button" onClick={() => setMode(item)} className={`h-7 rounded-md px-3 text-xs font-medium transition-colors cursor-pointer ${mode === item ? "bg-[var(--panel)] text-[var(--text)] surface-card" : "text-[var(--muted)] hover:text-[var(--text)]"}`}>
                {item === "tasks" ? "既有任务库" : "AI 需求拆解"}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => store.openSettings("pipeline")} className="h-8 rounded-lg border border-[var(--border)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">流水线设置</button>
            <Tooltip content="刷新流水线状态与任务库">
              <button type="button" aria-label="刷新" onClick={() => void runAction("refresh", () => store.loadPipelineLaunchData())} className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
                <IconRefresh size={14} className={busy === "refresh" ? "animate-spin" : ""} />
              </button>
            </Tooltip>
          </div>
        </div>

        {error && <div className="rounded-xl bg-[var(--err-soft)] p-3 text-ui text-[var(--err)]">{error}</div>}
        {message && <div className="rounded-xl bg-[var(--ok-soft)] p-3 text-ui text-[var(--ok)]">{message}</div>}

        {mode === "plan" && (
          <section className="rounded-2xl border border-[var(--border)] bg-[var(--panel)] p-4 space-y-3 surface-card">
            <div className="space-y-1">
              <h2 className="text-base font-semibold">AI 需求拆解</h2>
              <p className="text-xs text-[var(--muted)]">规划仅只读扫描仓库生成任务草稿，不会自动落盘或启动写代码 Worker，请确认下方任务图后再启动。</p>
            </div>
            <textarea value={requirement} onChange={(event) => setRequirement(event.target.value)} rows={4} placeholder="描述要实现的完整需求、约束与验收重点..." className="w-full resize-y rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 text-ui focus:border-[var(--border-strong)] focus:outline-none" />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">{requirement.length} 字符</span>
              <div className="flex gap-1.5">
                {state.planningActive ? (
                  <button type="button" onClick={() => void store.cancelPlan()} className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--err)]/30 px-3 text-xs font-medium text-[var(--err)] transition-colors hover:bg-[var(--err-soft)] cursor-pointer">
                    <IconSpinner size={14} className="animate-spin" />
                    <span>取消规划</span>
                  </button>
                ) : (
                  <button type="button" disabled={!requirement.trim() || busy !== null} onClick={() => void runAction("plan", async () => { await store.planRequirement(requirement); })} className="flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer disabled:opacity-45">
                    {busy === "plan" ? <IconSpinner size={14} className="animate-spin" /> : <IconWorkflow size={14} />}
                    <span>拆解任务图</span>
                  </button>
                )}
              </div>
            </div>
            {draftTasks && (
              <div className="flex flex-wrap gap-1.5 border-t border-[var(--border)] pt-3">
                <button type="button" onClick={() => store.setPlannedDraftTasks(null)} className="h-8 rounded-lg border border-[var(--border)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">清空草稿</button>
                <button type="button" disabled={busy !== null} onClick={() => void saveDraftToLibrary()} className="h-8 rounded-lg border border-[var(--border)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer disabled:opacity-45">仅保存至任务库</button>
                <button type="button" disabled={errors.length > 0 || busy !== null} onClick={() => { setSaveToDisk(true); void launch(); }} className="h-8 rounded-lg bg-[var(--brand)] px-2.5 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer disabled:opacity-45">保存任务书并启动运行</button>
              </div>
            )}
          </section>
        )}

        <section className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="min-w-0 rounded-2xl border border-[var(--border)] bg-[var(--panel)] p-3 space-y-2 surface-card">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-ui font-semibold">{mode === "plan" ? "规划草稿任务" : "任务库"}</h2>
                <div className="font-mono text-2xs tabular-nums text-[var(--muted)]">已选 {selectedTasks.length}/{sourceTasks.length}</div>
              </div>
              <button type="button" onClick={() => openEditor()} className="flex h-8 items-center gap-1 rounded-lg border border-[var(--border)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
                <IconAdd size={14} />
                <span>新建任务书</span>
              </button>
            </div>
            {mode === "tasks" && state.pipelineTasks?.validation_error && <div className="rounded-lg bg-[var(--err-soft)] p-2 text-xs text-[var(--err)]">{state.pipelineTasks.validation_error}</div>}
            {sourceTasks.length === 0 ? (
              <MascotEmpty
                name={mode === "plan" ? "scene-idea" : "scene-explore"}
                size={72}
                title={mode === "plan" ? "输入需求并拆解后，任务草稿会显示在这里" : "任务库为空，请新建任务书或改用 AI 拆解"}
                className="rounded-xl border border-dashed border-[var(--border)] p-6 text-[var(--muted)]"
              />
            ) : (
              <div className="space-y-2">
                {sourceTasks.map((task) => {
                  const checked = selectedOff[task.id] !== true;
                  return (
                    <div key={task.id} className="flex min-w-0 items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel-alt)] p-3 surface-card">
                      <input type="checkbox" checked={checked} onChange={() => toggleTask(task.id)} className="mt-1 h-4 w-4 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-semibold">{task.id}</span>
                          <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">P{task.priority ?? 100}</span>
                        </div>
                        <div className="mt-0.5 text-ui font-medium">{task.title || "未命名任务"}</div>
                        <div className="mt-1 line-clamp-2 text-xs text-[var(--muted)]">{task.goal}</div>
                        {task.depends_on.length > 0 && <div className="mt-1 font-mono text-2xs tabular-nums text-[var(--muted)]">依赖 {task.depends_on.join("、")}</div>}
                      </div>
                      <div className="flex shrink-0 gap-1">
                        <Tooltip content="编辑">
                          <button type="button" aria-label={`编辑 ${task.id}`} onClick={() => openEditor(task)} className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer">
                            <IconEdit size={14} />
                          </button>
                        </Tooltip>
                        {mode === "tasks" && (
                          <Tooltip content="删除">
                            <button type="button" aria-label={`删除 ${task.id}`} disabled={busy !== null} onClick={() => void deleteTask(task.id)} className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--err)] transition-colors hover:bg-[var(--err-soft)] cursor-pointer disabled:opacity-45">
                              <IconTrash size={14} />
                            </button>
                          </Tooltip>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <aside className="min-w-0 rounded-2xl border border-[var(--border)] bg-[var(--panel)] p-3 space-y-3 surface-card">
            <div>
              <h2 className="text-ui font-semibold">DAG 预检</h2>
              <div className="font-mono text-2xs tabular-nums text-[var(--muted)]">{layout.layers.length} 层拓扑</div>
            </div>
            <div className="flex gap-2 overflow-x-auto pb-1">
              {layout.layers.map((layer, index) => (
                <div key={index} className="w-32 shrink-0 rounded-xl bg-[var(--panel-alt)] p-2">
                  <div className="mb-1.5 font-mono text-2xs tabular-nums text-[var(--muted)]">第 {index + 1} 层</div>
                  <div className="space-y-1">
                    {layer.map((id) => <div key={id} className="truncate rounded-md bg-[var(--panel)] px-2 py-1 font-mono text-xs">{id}</div>)}
                  </div>
                </div>
              ))}
            </div>
            {errors.length > 0 && (
              <div className="space-y-1.5 rounded-xl bg-[var(--err-soft)] p-2.5">
                {errors.map((item) => <div key={item} className="flex items-start gap-1.5 text-xs text-[var(--err)]"><IconFailed size={12} className="mt-0.5 shrink-0" />{item}</div>)}
              </div>
            )}
            {overlaps.length > 0 && (
              <div className="rounded-xl bg-[var(--warn-soft)] p-2.5 text-xs text-[var(--warn)]">
                <div className="font-medium">路径范围重叠（将自动串行）</div>
                {overlaps.map(([a, b]) => <div key={`${a}-${b}`} className="mt-1 font-mono">{a} ↔ {b}</div>)}
              </div>
            )}
            {errors.length === 0 && overlaps.length === 0 && <div className="rounded-xl bg-[var(--ok-soft)] p-2.5 text-xs text-[var(--ok)]">依赖与修改范围预检通过</div>}
          </aside>
        </section>

        <footer className="rounded-2xl border border-[var(--border)] bg-[var(--panel)] p-3 surface-card">
          <div className="flex flex-wrap items-center gap-3">
            <input value={branchInput} onChange={(event) => setBranchInput(event.target.value)} placeholder="默认 tomia/integration/run-..." className="h-9 min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 font-mono text-xs focus:border-[var(--border-strong)] focus:outline-none" />
            <label className="flex items-center gap-1.5 text-ui text-[var(--text-secondary)]">
              <input type="checkbox" checked={saveToDisk} onChange={(event) => setSaveToDisk(event.target.checked)} className="h-4 w-4" />
              <span>保存任务书至 <code className="font-mono text-xs">.tomia/tasks/</code></span>
            </label>
            <button type="button" disabled={!canLaunch} onClick={() => void launch()} className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--brand)] px-4 text-ui font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer disabled:cursor-default disabled:opacity-45">
              {busy === "launch" ? <IconSpinner size={14} className="animate-spin" /> : <IconCheck size={14} />}
              <span>确认并启动运行</span>
            </button>
          </div>
        </footer>
      </div>

      <Dialog open={editingTask !== null} onClose={() => setEditingTask(null)} label="编辑任务书" size="md">
        {editingTask && (
          <div className="max-h-[min(720px,86vh)] overflow-y-auto rounded-2xl border border-[var(--border-strong)] bg-[var(--panel)] p-4 space-y-3" style={{ boxShadow: "var(--shadow-popover)" }}>
            <div className="text-base font-semibold">{editingOriginalId ? `编辑 ${editingOriginalId}` : "新建任务书"}</div>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="任务 ID"><input value={editingTask.id} onChange={(event) => patchEditing({ id: event.target.value })} className={inputClass()} /></Field>
              <Field label="优先级"><input type="number" value={editingTask.priority ?? 100} onChange={(event) => patchEditing({ priority: Number(event.target.value) })} className={inputClass()} /></Field>
            </div>
            <Field label="标题"><input value={editingTask.title} onChange={(event) => patchEditing({ title: event.target.value })} className={inputClass()} /></Field>
            <Field label="目标"><textarea rows={3} value={editingTask.goal} onChange={(event) => patchEditing({ goal: event.target.value })} className={inputClass()} /></Field>
            <Field label="验收标准（每行一项）"><textarea rows={3} value={briefText(editingTask.acceptance)} onChange={(event) => patchEditing({ acceptance: lines(event.target.value) })} className={inputClass()} /></Field>
            <Field label="允许修改范围（每行一个 glob）"><textarea rows={2} value={briefText(editingTask.scope.paths)} onChange={(event) => patchEditing({ scope: { ...editingTask.scope, paths: lines(event.target.value) } })} className={inputClass()} /></Field>
            <Field label="非目标（每行一项）"><textarea rows={2} value={briefText(editingTask.non_goals)} onChange={(event) => patchEditing({ non_goals: lines(event.target.value) })} className={inputClass()} /></Field>
            <Field label="依赖任务 ID（逗号分隔）"><input value={editingTask.depends_on.join(", ")} onChange={(event) => patchEditing({ depends_on: event.target.value.split(",").map((item) => item.trim()).filter(Boolean) })} className={inputClass()} /></Field>
            {sourceTasks.filter((task) => task.id !== editingOriginalId).length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {sourceTasks.filter((task) => task.id !== editingOriginalId).map((task) => {
                  const active = editingTask.depends_on.includes(task.id);
                  return (
                    <button key={task.id} type="button" onClick={() => patchEditing({ depends_on: active ? editingTask.depends_on.filter((id) => id !== task.id) : [...editingTask.depends_on, task.id] })} className={`h-6 rounded-full px-2 font-mono text-2xs tabular-nums transition-colors cursor-pointer ${active ? "bg-[var(--accent)] text-[var(--on-solid)]" : "bg-[var(--panel-alt)] text-[var(--muted)] hover:text-[var(--text)]"}`}>
                      {task.id}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="flex justify-end gap-2 border-t border-[var(--border)] pt-3">
              <button type="button" onClick={() => setEditingTask(null)} className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] cursor-pointer">取消</button>
              <button type="button" onClick={() => void saveEditor()} className="h-8 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 active:scale-[0.97] cursor-pointer">保存任务书</button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
