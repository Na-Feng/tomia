import { useEffect, useMemo, useRef, useState } from "react";
import { ASSISTANT_LIMITS } from "../../assistant-schemas";
import type { AssistantAvatar, AssistantRecord, AssistantTone } from "../../types";
import { uploadImage } from "../api";
import { countAssistantsByStatus, filterAndSortAssistants, type AssistantListItem, type AssistantStatusFilter } from "../assistantListUtils";
import {
  IconAdd, IconArrowLeft, IconChevronDown, IconClose, IconCopy, IconEdit, IconImage,
  IconSearch, IconSpinner, IconTools, IconTrash, iconForBrand,
} from "../icons";
import { avatarLabels } from "../mascotAssets";
import { store, useWorkbench } from "../store";
import { pushToast } from "../toast";
import { AssistantAvatar as AvatarView, TONE_HUE } from "./AssistantAvatar";
import { ModelSelector, resolveModelDisplay, type ModelSelection } from "./ModelSelector";
import { Popover, Tooltip } from "./Overlay";
import {
  Field, LeaveConfirmDialog, SETTINGS_INPUT, SegmentedControl, SettingsPageHeader,
  SettingsSection, Switch, UnsavedChangesBar, type SettingsGuardHandle,
} from "./SettingsPrimitives";
import { MascotEmpty } from "./TomiaMascot";

const TONES: AssistantTone[] = ["blue", "green", "amber", "rose", "violet", "slate"];
const EMOJIS = ["🤖", "🧭", "🧪", "✍️", "🔍", "🛠️"] as const;
const MAX_PROMPT = ASSISTANT_LIMITS.maxPrompt;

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
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<AssistantStatusFilter>("all");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [leaveBackOpen, setLeaveBackOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const selected = editingId ? assistants.find((item) => item.id === editingId) : undefined;
  const current = draft ?? (selected ? toDraft(selected) : null);
  const isNew = Boolean(draft && !draft.id);
  const dirty = Boolean(draft);
  const atLimit = assistants.length >= ASSISTANT_LIMITS.maxAssistants;

  const counts = useMemo(() => countAssistantsByStatus(assistants), [assistants]);
  const visibleAssistants = useMemo(
    () => filterAndSortAssistants(assistants, query, statusFilter),
    [assistants, query, statusFilter],
  );

  function openEdit(record: AssistantRecord) {
    setEditingId(record.id);
    setDraft(null);
    setError(null);
  }

  function startNew() {
    setDraft(emptyDraft(state.discovery?.engines.find((e) => e.installed)?.engine ?? "claude-code"));
    setEditingId(null);
    setError(null);
  }

  function closeEditor() {
    setDraft(null);
    setEditingId(null);
    setError(null);
    setLeaveBackOpen(false);
  }

  function requestBack() {
    if (dirty) setLeaveBackOpen(true);
    else closeEditor();
  }

  function patch(next: Partial<Draft>) {
    setDraft((prev) => ({ ...(prev ?? (current as Draft)), ...next }));
  }

  function discard() {
    if (isNew) {
      closeEditor();
      return;
    }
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
      setEditingId(saved.id);
      pushToast(current.id ? "已保存助手配置" : "已新建助手", "ok");
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function saveAndBack() {
    const ok = await save();
    if (ok) closeEditor();
    else setLeaveBackOpen(false);
  }

  registerGuard({ isDirty: () => dirty, save, discard });

  useEffect(() => {
    store.setSettingsDirty(dirty);
  }, [dirty]);

  useEffect(() => () => store.setSettingsDirty(false), []);

  async function toggleEnabled(record: AssistantListItem, enabled: boolean) {
    setTogglingId(record.id);
    setError(null);
    try {
      await store.saveAssistant({
        id: record.id,
        name: record.name,
        avatar: record.avatar,
        ...(record.description ? { description: record.description } : {}),
        profile: record.profile,
        system_prompt: record.system_prompt,
        access: record.access,
        enabled,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingId((id) => (id === record.id ? null : id));
    }
  }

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
    setError(null);
    try {
      await store.deleteAssistant(id);
      if (editingId === id) closeEditor();
      pushToast("已删除助手", "ok");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function duplicate(id: string) {
    setError(null);
    try {
      const copy = await store.duplicateAssistant(id);
      setEditingId(copy.id);
      setDraft(null);
      pushToast(`已复制为「${copy.name}」`, "ok");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  if (current) {
    return (
      <div className="mx-auto max-w-3xl">
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={requestBack}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-ui font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconArrowLeft size={14} />
            返回助手列表
          </button>
          <span className="text-xs text-[var(--muted)]">
            {isNew ? "新建助手" : `编辑助手 · ${selected?.name ?? current.name}`}
          </span>
        </div>

        {error && !dirty && (
          <div role="alert" className="mb-4 rounded-lg border border-[var(--err)] bg-[var(--err-soft)] px-3 py-2 text-xs text-[var(--err)]">
            {error}
          </div>
        )}

        <AssistantEditor
          key={current.id ?? "new"}
          draft={current}
          invalid={selected?.invalid}
          discovery={state.discovery}
          onPatch={patch}
          onPickAvatar={() => fileRef.current?.click()}
          uploading={uploading}
          onDelete={current.id ? () => void remove(current.id!) : undefined}
          onDuplicate={current.id && !dirty && !atLimit ? () => void duplicate(current.id!) : undefined}
        />

        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void uploadAvatar(file);
            event.target.value = "";
          }}
        />

        <UnsavedChangesBar
          dirty={dirty}
          saving={saving}
          label={isNew ? "新助手尚未保存" : "当前助手有未保存修改"}
          error={dirty ? error ?? undefined : undefined}
          saveDisabled={!current.name.trim()}
          onDiscard={discard}
          onSave={save}
        />

        <LeaveConfirmDialog
          open={leaveBackOpen}
          saving={saving}
          onCancel={() => setLeaveBackOpen(false)}
          onDiscard={closeEditor}
          onSaveAndLeave={saveAndBack}
        />
      </div>
    );
  }

  const filterOptions: Array<{ id: AssistantStatusFilter; label: string; count: number; danger?: boolean }> = [
    { id: "all", label: "全部", count: counts.all },
    { id: "enabled", label: "已启用", count: counts.enabled },
    { id: "disabled", label: "停用", count: counts.disabled },
    ...(counts.invalid > 0 ? [{ id: "invalid" as const, label: "失效", count: counts.invalid, danger: true }] : []),
  ];
  const hasFilter = query.trim().length > 0 || statusFilter !== "all";
  const summary = assistants.length
    ? `共 ${counts.all} 个助手，已启用 ${counts.enabled} 个${counts.invalid > 0 ? `，${counts.invalid} 个配置失效` : ""}。在对话里用「助手」即可唤起。`
    : "把引擎、模型和提示词保存成助手，在对话里用「助手」唤起单个或多个。";

  return (
    <div>
      <SettingsPageHeader
        title="自定义助手"
        description={summary}
        action={
          <button
            type="button"
            onClick={startNew}
            disabled={atLimit}
            title={atLimit ? `最多可创建 ${ASSISTANT_LIMITS.maxAssistants} 个助手` : undefined}
            className="flex h-8 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
          >
            <IconAdd size={14} />
            新建助手
          </button>
        }
      />

      {error && (
        <div role="alert" className="mb-4 rounded-lg border border-[var(--err)] bg-[var(--err-soft)] px-3 py-2 text-xs text-[var(--err)]">
          {error}
        </div>
      )}

      {assistants.length > 0 && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <label className="flex h-9 w-full items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 text-[var(--muted)] transition-colors focus-within:border-[var(--border-strong)] focus-within:bg-[var(--panel)] sm:w-72">
            <IconSearch size={14} className="shrink-0" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索助手名称、简介或模型…"
              className="min-w-0 flex-1 bg-transparent text-ui text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none"
            />
            {query && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setQuery("")}
                className="flex h-5 w-5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                <IconClose size={12} />
              </button>
            )}
          </label>

          <div role="group" aria-label="按状态筛选" className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] p-1">
            {filterOptions.map((option) => {
              const active = statusFilter === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setStatusFilter(option.id)}
                  className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                    active
                      ? "bg-[var(--panel)] text-[var(--text)] ring-1 ring-[var(--border)]"
                      : option.danger
                        ? "text-[var(--err)] hover:bg-[var(--hover)]"
                        : "text-[var(--muted)] hover:text-[var(--text)]"
                  }`}
                >
                  <span>{option.label}</span>
                  <span className={`text-2xs tabular-nums ${active ? "text-[var(--muted)]" : "opacity-75"}`}>{option.count}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {assistants.length === 0 ? (
        <div className="flex flex-col items-center rounded-xl border border-dashed border-[var(--border)] px-4 py-14">
          <MascotEmpty
            name="scene-team"
            size={96}
            title="新建你的第一个助手"
            description="为常用任务预设引擎、模型与提示词，一键唤起。"
            className="text-[var(--text)]"
          />
          <button
            type="button"
            onClick={startNew}
            className="mt-4 flex h-8 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
          >
            <IconAdd size={14} />
            新建助手
          </button>
        </div>
      ) : visibleAssistants.length === 0 ? (
        <div className="flex flex-col items-center rounded-xl border border-dashed border-[var(--border)] px-4 py-12">
          <MascotEmpty
            name="scene-search"
            size={72}
            title="没有匹配的助手"
            description="试试更换关键词，或切换状态筛选。"
            className="text-[var(--text)]"
          />
          {hasFilter && (
            <button
              type="button"
              onClick={() => { setQuery(""); setStatusFilter("all"); }}
              className="mt-4 h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              清空筛选
            </button>
          )}
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {visibleAssistants.map((record) => (
            <AssistantCard
              key={record.id}
              record={record}
              discovery={state.discovery}
              toggling={togglingId === record.id}
              canDuplicate={!atLimit}
              onEdit={() => openEdit(record)}
              onToggle={(enabled) => void toggleEnabled(record, enabled)}
              onDuplicate={() => void duplicate(record.id)}
              onDelete={() => void remove(record.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function AssistantCard({ record, discovery, toggling, canDuplicate, onEdit, onToggle, onDuplicate, onDelete }: {
  record: AssistantListItem;
  discovery: ReturnType<typeof useWorkbench>["discovery"];
  toggling: boolean;
  canDuplicate: boolean;
  onEdit: () => void;
  onToggle: (enabled: boolean) => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const display = resolveModelDisplay(record.profile, discovery);
  const BrandIcon = display.brandSlug ? iconForBrand(display.brandSlug) : undefined;
  const muted = !record.enabled && !record.invalid;

  return (
    <article className={`group flex flex-col rounded-xl border bg-[var(--panel)] p-4 transition-colors surface-card ${record.invalid ? "border-[var(--err)]/50 hover:border-[var(--err)]" : "border-[var(--border)] hover:border-[var(--border-strong)]"}`}>
      <div className="flex items-start gap-3">
        <button
          type="button"
          onClick={onEdit}
          className="flex min-w-0 flex-1 items-center gap-3 text-left cursor-pointer"
        >
          <span className={muted ? "opacity-50 grayscale" : ""}>
            <AvatarView avatar={record.avatar} name={record.name} size={40} />
          </span>
          <span className="min-w-0 flex-1">
            <span className={`block truncate text-ui font-medium ${muted ? "text-[var(--muted)]" : "text-[var(--text)]"}`}>
              {record.name}
            </span>
            <span className="mt-1 flex flex-wrap items-center gap-1.5">
              {record.invalid && (
                <span className="rounded-full bg-[var(--err-soft)] px-1.5 py-0.5 text-2xs font-medium text-[var(--err)]">
                  失效
                </span>
              )}
              {!record.enabled && !record.invalid && (
                <span className="rounded-full bg-[var(--panel-alt)] px-1.5 py-0.5 text-2xs text-[var(--muted)]">
                  已停用
                </span>
              )}
              {record.access === "read_only" && (
                <span className="rounded-full bg-[var(--panel-alt)] px-1.5 py-0.5 text-2xs text-[var(--muted)]">
                  只读
                </span>
              )}
            </span>
          </span>
        </button>
        <div className="pt-0.5">
          <Switch checked={record.enabled} disabled={toggling} label={`启用 ${record.name}`} onChange={onToggle} />
        </div>
      </div>

      <button
        type="button"
        onClick={onEdit}
        className="mt-3 block w-full flex-1 text-left cursor-pointer"
      >
        {record.invalid ? (
          <p className="line-clamp-2 min-h-9 text-xs leading-4.5 text-[var(--err)]">配置不可用：{record.invalid}</p>
        ) : record.description ? (
          <p className="line-clamp-2 min-h-9 text-xs leading-4.5 text-[var(--muted)]">{record.description}</p>
        ) : (
          <p className="min-h-9 text-xs leading-4.5 text-[var(--muted)] opacity-55">未填写简介 · 点击编辑提示词与模型</p>
        )}
      </button>

      <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--border)] pt-3">
        <Tooltip content={display.tooltip}>
          <button
            type="button"
            onClick={onEdit}
            className="flex min-w-0 items-center gap-1.5 text-left text-2xs text-[var(--muted)] transition-colors hover:text-[var(--text)] cursor-pointer"
          >
            {BrandIcon ? <BrandIcon size={14} className="shrink-0" /> : <IconTools size={12} className="shrink-0" />}
            <span className="truncate font-mono">{display.modelLabel}</span>
          </button>
        </Tooltip>

        <div className={`flex shrink-0 items-center gap-1 transition-opacity ${confirmDelete ? "opacity-100" : "opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100"}`}>
          {canDuplicate && !confirmDelete && (
            <button
              type="button"
              title="复制助手"
              aria-label={`复制 ${record.name}`}
              onClick={onDuplicate}
              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconCopy size={14} />
            </button>
          )}
          <button
            type="button"
            aria-label={confirmDelete ? `确认删除 ${record.name}` : `删除 ${record.name}`}
            title={confirmDelete ? "再次点击确认删除，历史输出会保留" : "删除助手"}
            onClick={() => { if (confirmDelete) onDelete(); else setConfirmDelete(true); }}
            onBlur={() => setConfirmDelete(false)}
            className={`flex h-7 items-center justify-center gap-1 rounded-md text-2xs transition-colors cursor-pointer ${
              confirmDelete
                ? "border border-[var(--err)] bg-[var(--err-soft)] px-2 font-medium text-[var(--err)]"
                : "w-7 text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--err)]"
            }`}
          >
            <IconTrash size={14} />
            {confirmDelete && <span>确认</span>}
          </button>
        </div>
      </div>
    </article>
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
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const avatarBtnRef = useRef<HTMLButtonElement>(null);
  const modelBtnRef = useRef<HTMLButtonElement>(null);

  const emojiTone = draft.avatar.kind === "emoji" ? draft.avatar.tone : undefined;
  const modelDisplay = resolveModelDisplay(draft.selection, discovery);
  const BrandIcon = modelDisplay.brandSlug ? iconForBrand(modelDisplay.brandSlug) : undefined;

  return (
    <div className="space-y-5">
      {invalid && (
        <div role="alert" className="rounded-lg border border-[var(--err)] bg-[var(--err-soft)] px-3 py-2 text-xs text-[var(--err)]">
          当前配置不可用：{invalid}。请重新选择引擎或供应商后保存。
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--panel)] px-4 py-3 surface-card">
        <div className="min-w-0">
          <div className="text-ui font-medium text-[var(--text)]">启用助手</div>
          <div className="mt-1 text-xs text-[var(--muted)]">停用后不会出现在唤起列表中，历史输出保留。</div>
        </div>
        <div className="flex items-center gap-2">
          <Switch checked={draft.enabled} label="启用助手" onChange={(enabled) => onPatch({ enabled })} />
          {(onDuplicate || onDelete) && <span className="mx-1 h-5 w-px bg-[var(--border)]" />}
          {onDuplicate && (
            <button
              type="button"
              onClick={onDuplicate}
              className="flex h-8 items-center gap-1 rounded-lg border border-[var(--border)] px-3 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconCopy size={14} />
              复制
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              aria-label="删除助手"
              title={confirmDelete ? "历史对话中的输出会保留" : "删除助手"}
              onClick={() => { if (confirmDelete) onDelete(); else setConfirmDelete(true); }}
              onBlur={() => setConfirmDelete(false)}
              className={`flex h-8 items-center gap-1 rounded-lg border px-3 text-xs transition-colors cursor-pointer ${
                confirmDelete
                  ? "border-[var(--err)] bg-[var(--err-soft)] text-[var(--err)]"
                  : "border-[var(--border)] text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--err)]"
              }`}
            >
              <IconTrash size={14} />
              {confirmDelete ? "确认删除" : "删除"}
            </button>
          )}
        </div>
      </div>

      <SettingsSection title="身份">
        <div className="flex flex-col items-start gap-4 px-5 py-4 sm:flex-row">
          <div className="flex shrink-0 flex-col items-center gap-2">
            <button
              ref={avatarBtnRef}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={avatarOpen}
              onClick={() => setAvatarOpen((open) => !open)}
              className="group relative rounded-2xl transition-opacity hover:opacity-90 cursor-pointer"
              title="更换头像"
            >
              <AvatarView avatar={draft.avatar} name={draft.name || "助手"} size={64} />
              <span className="absolute -right-1 -bottom-1 flex h-6 w-6 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--panel)] text-[var(--muted)] shadow-sm transition-colors group-hover:text-[var(--text)]">
                {uploading ? <IconSpinner size={12} className="animate-spin" /> : <IconEdit size={12} />}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setAvatarOpen((open) => !open)}
              className="text-2xs text-[var(--muted)] transition-colors hover:text-[var(--text)] cursor-pointer"
            >
              更换头像
            </button>
            <Popover
              open={avatarOpen}
              onClose={() => setAvatarOpen(false)}
              anchorRef={avatarBtnRef}
              className="w-80 max-w-[calc(100vw-32px)] space-y-3 overflow-y-auto p-3"
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-[var(--text)]">选择头像</span>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => { setAvatarOpen(false); onPickAvatar(); }}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border)] px-2 text-2xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer"
                >
                  {uploading ? <IconSpinner size={12} className="animate-spin" /> : <IconImage size={12} />}
                  上传图片
                </button>
              </div>
              <div>
                <div className="mb-1.5 text-2xs font-medium text-[var(--muted)]">预设形象</div>
                <div className="grid grid-cols-5 gap-1.5">
                  {Object.entries(avatarLabels).map(([key, label]) => {
                    const active = draft.avatar.kind === "preset" && draft.avatar.key === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        title={label}
                        aria-label={label}
                        aria-pressed={active}
                        onClick={() => { onPatch({ avatar: { kind: "preset", key } }); setAvatarOpen(false); }}
                        className={`flex aspect-square items-center justify-center rounded-lg transition cursor-pointer ${active ? "bg-[var(--select-bg)] ring-2 ring-[var(--accent)]" : "hover:bg-[var(--hover)]"}`}
                      >
                        <AvatarView avatar={{ kind: "preset", key }} name={label} size={34} />
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="border-t border-[var(--border)] pt-2.5">
                <div className="mb-1.5 text-2xs font-medium text-[var(--muted)]">表情与底色</div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {EMOJIS.map((emoji) => {
                    const active = draft.avatar.kind === "emoji" && draft.avatar.value === emoji;
                    return (
                      <button
                        key={emoji}
                        type="button"
                        aria-label={emoji}
                        aria-pressed={active}
                        onClick={() => onPatch({ avatar: { kind: "emoji", value: emoji, tone: emojiTone ?? "blue" } })}
                        className={`flex h-8 w-8 items-center justify-center rounded-lg text-base transition cursor-pointer ${active ? "bg-[var(--select-bg)] ring-2 ring-[var(--accent)]" : "hover:bg-[var(--hover)]"}`}
                      >
                        {emoji}
                      </button>
                    );
                  })}
                </div>
                <div className="mt-2 flex items-center gap-2">
                  {TONES.map((tone) => (
                    <button
                      key={tone}
                      type="button"
                      title={emojiTone ? undefined : "选择表情后可设置底色"}
                      disabled={!emojiTone}
                      aria-label={`底色 ${tone}`}
                      aria-pressed={emojiTone === tone}
                      onClick={() => onPatch({ avatar: { kind: "emoji", value: draft.avatar.kind === "emoji" ? draft.avatar.value : "🤖", tone } })}
                      className={`h-5 w-5 rounded-full transition disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer ${emojiTone === tone ? "ring-2 ring-[var(--text)] ring-offset-2 ring-offset-[var(--panel)]" : "hover:scale-110"}`}
                      style={{ background: TONE_HUE[tone] }}
                    />
                  ))}
                </div>
              </div>
            </Popover>
          </div>

          <div className="grid w-full min-w-0 flex-1 gap-3 sm:grid-cols-2">
            <Field label="名称" required hint={`${draft.name.length}/${ASSISTANT_LIMITS.maxName}`}>
              <input
                value={draft.name}
                maxLength={ASSISTANT_LIMITS.maxName}
                onChange={(e) => onPatch({ name: e.target.value })}
                placeholder="例如：代码审查员"
                className={SETTINGS_INPUT}
              />
            </Field>
            <Field label="简介" hint="可选">
              <input
                value={draft.description}
                maxLength={ASSISTANT_LIMITS.maxDescription}
                onChange={(e) => onPatch({ description: e.target.value })}
                placeholder="一句话说明它擅长什么"
                className={SETTINGS_INPUT}
              />
            </Field>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title="引擎与模型">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          <div className="min-w-0 flex-1">
            <div className="text-ui font-medium text-[var(--text)]">运行配置</div>
            <div className="mt-1 text-xs text-[var(--muted)]">选择该助手使用的引擎、供应商、模型与思考深度。</div>
          </div>
          <button
            ref={modelBtnRef}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={modelOpen}
            onClick={() => setModelOpen((open) => !open)}
            className="flex min-h-10 max-w-full items-center gap-2.5 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 py-1.5 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--hover)] cursor-pointer"
          >
            {BrandIcon ? <BrandIcon size={16} className="shrink-0" /> : <IconTools size={14} className="shrink-0 text-[var(--muted)]" />}
            <span className="min-w-0">
              <span className="block max-w-56 truncate font-mono text-xs font-medium text-[var(--text)]">{modelDisplay.modelLabel}</span>
              <span className="block truncate text-2xs text-[var(--muted)]">
                {modelDisplay.sourceLabel}{draft.selection.effort ? ` · ${draft.selection.effort}` : ""}
              </span>
            </span>
            <IconChevronDown size={14} className="shrink-0 text-[var(--muted)]" />
          </button>
          <Popover
            open={modelOpen}
            onClose={() => setModelOpen(false)}
            anchorRef={modelBtnRef}
            align="end"
            className="flex w-112 max-w-[calc(100vw-32px)] flex-col overflow-hidden p-3"
          >
            <ModelSelector
              value={draft.selection}
              discovery={discovery}
              onChange={(next) => onPatch({ selection: next })}
              onSelectComplete={() => setModelOpen(false)}
            />
          </Popover>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          <div>
            <div className="text-ui font-medium text-[var(--text)]">读写权限</div>
            <div className="mt-1 text-xs text-[var(--muted)]">规划模式或无工作目录的会话会强制只读。</div>
          </div>
          <SegmentedControl
            value={draft.access}
            options={[{ id: "write", label: "可读写" }, { id: "read_only", label: "只读" }]}
            onChange={(access) => onPatch({ access })}
          />
        </div>
      </SettingsSection>

      <SettingsSection title="系统提示词" description="定义助手的角色、关注点与输出要求。">
        <div className="px-5 py-4">
          <textarea
            value={draft.systemPrompt}
            maxLength={MAX_PROMPT}
            rows={10}
            onChange={(e) => onPatch({ systemPrompt: e.target.value })}
            placeholder="例如：你是一名严格的代码审查员，重点关注边界条件与错误处理。"
            className={`${SETTINGS_INPUT} h-auto min-h-48 resize-y py-3 font-mono text-xs leading-5`}
          />
          <div className={`mt-2 text-right text-2xs tabular-nums ${draft.systemPrompt.length > MAX_PROMPT * 0.9 ? "text-[var(--warn)]" : "text-[var(--muted)]"}`}>
            {draft.systemPrompt.length} / {MAX_PROMPT}
          </div>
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
    name: "",
    description: "",
    avatar: { kind: "emoji", value: "🤖", tone: "blue" },
    selection: { engine, provider_source: "native" },
    systemPrompt: "",
    access: "write",
    enabled: true,
  };
}
