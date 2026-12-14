import { useRef, useState } from "react";
import type { AssistantAvatar, AssistantRecord, AssistantTone } from "../../types";
import { uploadImage } from "../api";
import { store, useWorkbench } from "../store";
import type { ModelSelection } from "./ModelSelector";
import { ModelSelector } from "./ModelSelector";
import { Field, SETTINGS_INPUT, SettingsPageHeader, SettingsSection, SegmentedControl, Switch, UnsavedChangesBar, type SettingsGuardHandle } from "./SettingsPrimitives";
import { AssistantAvatar as AvatarView, TONE_HUE } from "./AssistantAvatar";
import { IconAdd, IconCopy, IconSpinner, IconTrash, IconImage } from "../icons";
import { avatarLabels } from "../mascotAssets";
import { MascotEmpty } from "./TomiaMascot";

const TONES: AssistantTone[] = ["blue", "green", "amber", "rose", "violet", "slate"];
const EMOJIS = ["🤖", "🧭", "🧪", "✍️", "🔍", "🛠️"] as const;
const MAX_PROMPT = 8000;

interface Draft {
  id?: string;
  name: string;
  description: string;
  avatar: AssistantAvatar;
  selection: ModelSelection;
  systemPrompt: string;
  access: "write" | "read_only";
  enabled: boolean;
}

export function AssistantsSettingsTab({ registerGuard }: { registerGuard: (handle: SettingsGuardHandle) => void }) {
  const state = useWorkbench();
  const assistants = state.assistants;
  const [selectedId, setSelectedId] = useState<string | null>(assistants[0]?.id ?? null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const selected = assistants.find((item) => item.id === selectedId);
  const current = draft ?? (selected ? toDraft(selected) : null);
  const dirty = Boolean(draft);

  function pick(record: AssistantRecord) {
    setDraft(null);
    setSelectedId(record.id);
    setError(null);
  }

  function startNew() {
    setDraft(emptyDraft(state.discovery?.engines.find((e) => e.installed)?.engine ?? "claude-code"));
    setSelectedId(null);
    setError(null);
  }

  function patch(next: Partial<Draft>) {
    setDraft((prev) => ({ ...(prev ?? (current as Draft)), ...next }));
  }

  function discard() {
    setDraft(null);
    setError(null);
  }

  async function save(): Promise<boolean> {
    if (!current) return true;
    setSaving(true);
    setError(null);
    try {
      const saved = await store.saveAssistant({
        ...(current.id ? { id: current.id } : {}),
        name: current.name,
        avatar: current.avatar,
        ...(current.description ? { description: current.description } : {}),
        profile: {
          engine: current.selection.engine,
          provider_source: current.selection.provider_source,
          ...(current.selection.provider_id ? { provider_id: current.selection.provider_id } : {}),
          ...(current.selection.magpie_base_url ? { magpie_base_url: current.selection.magpie_base_url } : {}),
          ...(current.selection.model ? { model: current.selection.model } : {}),
          ...(current.selection.effort ? { effort: current.selection.effort } : {}),
        },
        system_prompt: current.systemPrompt,
        access: current.access,
        enabled: current.enabled,
      });
      setDraft(null);
      setSelectedId(saved.id);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  registerGuard({ isDirty: () => dirty, save, discard });

  async function uploadAvatar(file: File) {
    setUploading(true);
    setError(null);
    try {
      const image = await uploadImage(file, file.name);
      patch({ avatar: { kind: "image", artifact_uri: image.uri } });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  }

  async function remove(id: string) {
    try {
      await store.deleteAssistant(id);
      if (selectedId === id) setSelectedId(assistants.find((item) => item.id !== id)?.id ?? null);
      setDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function duplicate(id: string) {
    try {
      const copy = await store.duplicateAssistant(id);
      setSelectedId(copy.id);
      setDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const isNew = Boolean(draft && !draft.id);
  return (
    <div>
      <SettingsPageHeader
        title="自定义助手"
        description="把引擎、模型和提示词保存成助手，在对话里用「助手」唤起单个或多个。"
        action={<button type="button" onClick={startNew} disabled={isNew} className="flex h-8 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"><IconAdd size={14} />新建助手</button>}
      />
      {error && !dirty && <div role="alert" className="mb-4 rounded-lg border border-[var(--err)] bg-[var(--err-soft)] px-3 py-2 text-xs text-[var(--err)]">{error}</div>}
      <div className="grid items-start gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
        <nav aria-label="助手列表" className="space-y-0.5 md:sticky md:top-0">
          {isNew && current && (
            <div className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 surface-selected">
              <AvatarView avatar={current.avatar} name={current.name || "助手"} size={28} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ui font-medium text-[var(--text)]">{current.name.trim() || "新助手"}</span>
                <span className="block truncate text-2xs text-[var(--warn)]">未保存</span>
              </span>
            </div>
          )}
          {assistants.map((record) => {
            const active = selectedId === record.id && !isNew;
            return (
              <button
                key={record.id}
                type="button"
                aria-current={active}
                onClick={() => pick(record)}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors cursor-pointer ${active ? "surface-selected" : "hover:bg-[var(--hover)]"}`}
              >
                <span className={record.enabled ? "" : "opacity-50 grayscale"}><AvatarView avatar={record.avatar} name={record.name} size={28} /></span>
                <span className="min-w-0 flex-1">
                  <span className={`block truncate text-ui font-medium ${record.enabled ? "text-[var(--text)]" : "text-[var(--muted)]"}`}>{record.name}</span>
                  <span className="block truncate text-2xs text-[var(--muted)]">{record.profile.model ?? record.profile.engine}{record.access === "read_only" ? " · 只读" : ""}</span>
                </span>
                {active && dirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warn)]" />}
                {record.invalid ? <span title={record.invalid} className="shrink-0 rounded-full bg-[var(--err-soft)] px-1.5 py-0.5 text-2xs text-[var(--err)]">失效</span>
                  : !record.enabled && <span className="shrink-0 rounded-full bg-[var(--panel-alt)] px-1.5 py-0.5 text-2xs text-[var(--muted)]">停用</span>}
              </button>
            );
          })}
          {assistants.length === 0 && !isNew && <div className="rounded-lg border border-dashed border-[var(--border)] px-3 py-4 text-xs leading-5 text-[var(--muted)]">还没有助手。</div>}
        </nav>
        <div className="min-w-0">
          {current ? (
            <AssistantEditor
              key={current.id ?? "new"}
              draft={current}
              invalid={current.id ? assistants.find((item) => item.id === current.id)?.invalid : undefined}
              discovery={state.discovery}
              onPatch={patch}
              onPickAvatar={() => fileRef.current?.click()}
              uploading={uploading}
              onDelete={current.id ? () => void remove(current.id!) : undefined}
              onDuplicate={current.id && !dirty ? () => void duplicate(current.id!) : undefined}
            />
          ) : (
            <div className="flex flex-col items-center rounded-xl border border-dashed border-[var(--border)] px-4 py-12">
              <MascotEmpty name="scene-team" size={96} title={assistants.length ? "选择左侧助手进行编辑" : "新建你的第一个助手"} description="为常用任务预设引擎、模型与提示词，一键唤起。" className="text-[var(--text)]" />
              {!assistants.length && <button type="button" onClick={startNew} className="mt-4 flex h-8 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"><IconAdd size={14} />新建助手</button>}
            </div>
          )}
          <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadAvatar(file); event.target.value = ""; }} />
          {current && <UnsavedChangesBar dirty={dirty} saving={saving} label={isNew ? "新助手尚未保存" : "当前助手有未保存修改"} error={dirty ? error ?? undefined : undefined} saveDisabled={!current.name.trim()} onDiscard={discard} onSave={save} />}
        </div>
      </div>
    </div>
  );
}

function AssistantEditor({ draft, invalid, discovery, onPatch, onPickAvatar, uploading, onDelete, onDuplicate }: {
  draft: Draft;
  invalid?: string;
  discovery: ReturnType<typeof useWorkbench>["discovery"];
  onPatch: (next: Partial<Draft>) => void;
  onPickAvatar: () => void;
  uploading: boolean;
  onDelete?: () => void;
  onDuplicate?: () => void;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const emojiTone = draft.avatar.kind === "emoji" ? draft.avatar.tone : undefined;
  const pickerLabel = "w-12 shrink-0 pt-1.5 text-2xs font-medium text-[var(--muted)]";
  return (
    <div className="space-y-5">
      {invalid && <div role="alert" className="rounded-lg border border-[var(--err)] bg-[var(--err-soft)] px-3 py-2 text-xs text-[var(--err)]">当前配置不可用：{invalid}。请重新选择引擎或供应商后保存。</div>}

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--panel)] px-4 py-3 surface-card">
        <div className="min-w-0">
          <div className="text-ui font-medium text-[var(--text)]">启用助手</div>
          <div className="mt-0.5 text-xs text-[var(--muted)]">停用后不会出现在唤起列表中，历史输出保留。</div>
        </div>
        <div className="flex items-center gap-2">
          <Switch checked={draft.enabled} label="启用助手" onChange={(enabled) => onPatch({ enabled })} />
          {(onDuplicate || onDelete) && <span className="mx-1 h-5 w-px bg-[var(--border)]" />}
          {onDuplicate && <button type="button" onClick={onDuplicate} className="flex h-8 items-center gap-1 rounded-lg border border-[var(--border)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"><IconCopy size={14} />复制</button>}
          {onDelete && (
            <button
              type="button"
              aria-label="删除助手"
              title={confirmDelete ? "历史对话中的输出会保留" : "删除助手"}
              onClick={() => { if (confirmDelete) onDelete(); else setConfirmDelete(true); }}
              onBlur={() => setConfirmDelete(false)}
              className={`flex h-8 items-center gap-1 rounded-lg border px-2.5 text-xs transition-colors cursor-pointer ${confirmDelete ? "border-[var(--err)] bg-[var(--err-soft)] text-[var(--err)]" : "border-[var(--border)] text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--err)]"}`}
            >
              <IconTrash size={14} />{confirmDelete ? "确认删除" : "删除"}
            </button>
          )}
        </div>
      </div>

      <SettingsSection title="身份">
        <div className="flex items-start gap-4 px-4 py-4">
          <div className="flex shrink-0 flex-col items-center gap-2">
            <AvatarView avatar={draft.avatar} name={draft.name || "助手"} size={64} />
            <button type="button" onClick={onPickAvatar} disabled={uploading} className="flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer">
              {uploading ? <IconSpinner size={12} className="animate-spin" /> : <IconImage size={12} />}上传图片
            </button>
          </div>
          <div className="min-w-0 flex-1 space-y-3">
            <Field label="名称" required hint={`${draft.name.length}/24`}>
              <input value={draft.name} maxLength={24} onChange={(e) => onPatch({ name: e.target.value })} placeholder="例如：代码审查员" className={SETTINGS_INPUT} />
            </Field>
            <Field label="简介" hint="可选">
              <input value={draft.description} maxLength={200} onChange={(e) => onPatch({ description: e.target.value })} placeholder="一句话说明它擅长什么" className={SETTINGS_INPUT} />
            </Field>
          </div>
        </div>
        <div className="space-y-3 px-4 py-4">
          <div className="flex gap-3">
            <span className={pickerLabel}>形象</span>
            <div className="grid flex-1 grid-cols-[repeat(auto-fill,minmax(40px,1fr))] gap-1.5">
              {Object.entries(avatarLabels).map(([key, label]) => {
                const active = draft.avatar.kind === "preset" && draft.avatar.key === key;
                return (
                  <button key={key} type="button" title={label} aria-label={label} aria-pressed={active} onClick={() => onPatch({ avatar: { kind: "preset", key } })} className={`flex aspect-square items-center justify-center rounded-lg transition cursor-pointer ${active ? "bg-[var(--select-bg)] ring-2 ring-[var(--accent)]" : "hover:bg-[var(--hover)]"}`}>
                    <AvatarView avatar={{ kind: "preset", key }} name={label} size={32} />
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex gap-3">
            <span className={pickerLabel}>表情</span>
            <div className="flex flex-1 flex-wrap items-center gap-1.5">
              {EMOJIS.map((emoji) => {
                const active = draft.avatar.kind === "emoji" && draft.avatar.value === emoji;
                return <button key={emoji} type="button" aria-label={emoji} aria-pressed={active} onClick={() => onPatch({ avatar: { kind: "emoji", value: emoji, tone: emojiTone ?? "blue" } })} className={`flex h-8 w-8 items-center justify-center rounded-lg text-base transition cursor-pointer ${active ? "bg-[var(--select-bg)] ring-2 ring-[var(--accent)]" : "hover:bg-[var(--hover)]"}`}>{emoji}</button>;
              })}
              <span className="mx-1.5 h-5 w-px bg-[var(--border)]" />
              {TONES.map((tone) => (
                <button key={tone} type="button" title={emojiTone ? undefined : "选择表情后可设置底色"} disabled={!emojiTone} aria-label={`底色 ${tone}`} aria-pressed={emojiTone === tone} onClick={() => onPatch({ avatar: { kind: "emoji", value: draft.avatar.kind === "emoji" ? draft.avatar.value : "🤖", tone } })} className={`h-5 w-5 rounded-full transition disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer ${emojiTone === tone ? "ring-2 ring-[var(--text)] ring-offset-2 ring-offset-[var(--panel)]" : "hover:scale-110"}`} style={{ background: TONE_HUE[tone] }} />
              ))}
            </div>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title="引擎与模型">
        <div className="px-4 py-4">
          <ModelSelector value={draft.selection} discovery={discovery} onChange={(next) => onPatch({ selection: next })} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div>
            <div className="text-ui font-medium text-[var(--text)]">读写权限</div>
            <div className="mt-0.5 text-xs text-[var(--muted)]">规划模式或无工作目录的会话会强制只读。</div>
          </div>
          <SegmentedControl value={draft.access} options={[{ id: "write", label: "可读写" }, { id: "read_only", label: "只读" }]} onChange={(access) => onPatch({ access })} />
        </div>
      </SettingsSection>

      <SettingsSection title="系统提示词" description="定义助手的角色、关注点与输出要求。">
        <div className="px-4 py-4">
          <textarea value={draft.systemPrompt} maxLength={MAX_PROMPT} rows={8} onChange={(e) => onPatch({ systemPrompt: e.target.value })} placeholder="例如：你是一名严格的代码审查员，重点关注边界条件与错误处理。" className={`${SETTINGS_INPUT} h-auto min-h-40 resize-y py-2.5 font-mono text-xs leading-5`} />
          <div className={`mt-1.5 text-right text-2xs tabular-nums ${draft.systemPrompt.length > MAX_PROMPT * 0.9 ? "text-[var(--warn)]" : "text-[var(--muted)]"}`}>{draft.systemPrompt.length} / {MAX_PROMPT}</div>
        </div>
      </SettingsSection>
    </div>
  );
}

function toDraft(record: AssistantRecord): Draft {
  return {
    id: record.id,
    name: record.name,
    description: record.description ?? "",
    avatar: record.avatar,
    selection: {
      engine: record.profile.engine,
      provider_source: record.profile.provider_source,
      ...(record.profile.provider_id ? { provider_id: record.profile.provider_id } : {}),
      ...(record.profile.magpie_base_url ? { magpie_base_url: record.profile.magpie_base_url } : {}),
      ...(record.profile.model ? { model: record.profile.model } : {}),
      ...(record.profile.effort ? { effort: record.profile.effort } : {}),
    },
    systemPrompt: record.system_prompt,
    access: record.access,
    enabled: record.enabled,
  };
}

function emptyDraft(engine: ModelSelection["engine"]): Draft {
  return {
    name: "", description: "", avatar: { kind: "emoji", value: "🤖", tone: "blue" },
    selection: { engine, provider_source: "native" },
    systemPrompt: "", access: "write", enabled: true,
  };
}
