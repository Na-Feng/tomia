import { useEffect, type ReactNode } from "react";
import type { Icon } from "../icons";
import { Collapse, Dialog, MOD_KEY } from "./Overlay";

export interface SettingsGuardHandle {
  isDirty: () => boolean;
  save: () => Promise<boolean>;
  discard: () => void;
}

export function SettingsPageHeader({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 className="text-lg font-semibold text-[var(--text)]">{title}</h1>
        <p className="mt-1 text-ui text-[var(--muted)]">{description}</p>
      </div>
      {action}
    </div>
  );
}

export function SettingsSection({ title, description, children }: { title?: string; description?: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      {(title || description) && (
        <div>
          {title && <h2 className="text-xs font-medium text-[var(--muted)]">{title}</h2>}
          {description && <p className="mt-0.5 text-xs text-[var(--muted)]">{description}</p>}
        </div>
      )}
      <div className="rounded-xl border border-[var(--border)] bg-[var(--panel)] divide-y divide-[var(--border)] surface-card">{children}</div>
    </section>
  );
}

export function SettingsRow({ label, description, children }: { label: string; description?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-12 flex-wrap items-center justify-between gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-ui font-medium text-[var(--text)]">{label}</div>
        {description && <div className="mt-0.5 text-xs text-[var(--muted)]">{description}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

export const SETTINGS_INPUT = "h-9 w-full rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 text-ui text-[var(--text)] placeholder:text-[var(--muted)] transition-colors focus:border-[var(--border-strong)] focus:bg-[var(--panel)] focus:outline-none";

export function Field({ label, hint, required, className = "", children }: { label: string; hint?: ReactNode; required?: boolean; className?: string; children: ReactNode }) {
  return (
    <label className={`block space-y-1.5 ${className}`}>
      <span className="flex items-baseline justify-between gap-2 text-xs font-medium text-[var(--text-secondary)]">
        <span>{label}{required && <span className="ml-0.5 text-[var(--err)]">*</span>}</span>
        {hint && <span className="truncate font-normal text-[var(--muted)]">{hint}</span>}
      </span>
      {children}
    </label>
  );
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer ${checked ? "bg-[var(--accent)]" : "bg-[var(--panel-alt)] ring-1 ring-inset ring-[var(--border-strong)]"}`}
    >
      <span className={`absolute top-0.5 left-0 h-4 w-4 rounded-full shadow-sm transition-transform ${checked ? "translate-x-4.5 bg-[var(--on-solid)]" : "translate-x-0.5 bg-[var(--muted)]"}`} />
    </button>
  );
}

export function SegmentedControl<T extends string>({ value, options, onChange }: {
  value: T;
  options: Array<{ id: T; label: string; icon?: Icon }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] p-0.5">
      {options.map((option) => {
        const OptionIcon = option.icon;
        const active = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.id)}
            className={`inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors cursor-pointer ${active ? "bg-[var(--panel)] text-[var(--text)] surface-card" : "text-[var(--muted)] hover:text-[var(--text)]"}`}
          >
            {OptionIcon && <OptionIcon size={14} />}
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function NumberStepper({ value, min, max, onChange, ariaLabel, unit }: {
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  ariaLabel: string;
  unit?: string;
}) {
  const clamp = (next: number) => Math.max(min, Math.min(max, Number.isFinite(next) ? Math.trunc(next) : min));
  return (
    <div className="inline-flex h-8 items-center rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] p-0.5">
      <button
        type="button"
        disabled={value <= min}
        aria-label={`减少${ariaLabel}`}
        onClick={() => onChange(clamp(value - 1))}
        className="flex h-6 w-6 items-center justify-center rounded-md text-ui text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
      >
        −
      </button>
      <input
        type="number"
        min={min}
        max={max}
        value={value}
        aria-label={ariaLabel}
        onChange={(event) => onChange(clamp(Number(event.target.value)))}
        className="h-6 w-10 bg-transparent text-center font-mono text-ui tabular-nums text-[var(--text)] focus:outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      {unit && <span className="pr-1 text-xs text-[var(--muted)] select-none">{unit}</span>}
      <button
        type="button"
        disabled={value >= max}
        aria-label={`增加${ariaLabel}`}
        onClick={() => onChange(clamp(value + 1))}
        className="flex h-6 w-6 items-center justify-center rounded-md text-ui text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
      >
        +
      </button>
    </div>
  );
}

export function UnsavedChangesBar({ dirty, saving, label = "有未保存的更改", message, error, saveDisabled, onDiscard, onSave }: {
  dirty: boolean;
  saving: boolean;
  label?: string;
  saveDisabled?: boolean;
  message?: string;
  error?: string;
  onDiscard: () => void;
  onSave: () => Promise<unknown> | void;
}) {
  useEffect(() => {
    if (!dirty || saving || saveDisabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void onSave();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dirty, saving, saveDisabled, onSave]);

  return (
    <div className="sticky bottom-4 z-20 mt-6">
      {!dirty && (error || message) && (
        <div className={`rounded-xl border px-4 py-2.5 text-ui ${error ? "border-[var(--err)] text-[var(--err)]" : "border-[var(--border)] text-[var(--ok)]"} bg-[var(--panel)]`}>
          {error ?? message}
        </div>
      )}
      <Collapse open={dirty}>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-strong)] px-4 py-2.5 surface-popover">
          <div className="flex min-w-0 items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--warn)]" />
            <span className="text-ui font-medium text-[var(--text)]">{label}</span>
            {error && <span className="truncate text-xs text-[var(--err)]">{error}</span>}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" disabled={saving} onClick={onDiscard} className="h-8 rounded-lg border border-[var(--border)] px-3 text-ui font-medium transition-colors hover:bg-[var(--hover)] disabled:opacity-45 cursor-pointer">放弃更改</button>
            <button type="button" disabled={saving || saveDisabled} onClick={() => void onSave()} className="flex h-8 items-center gap-1.5 rounded-lg bg-[var(--brand)] px-3 text-ui font-medium text-[var(--on-solid)] transition-opacity hover:opacity-95 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer">
              {saving ? "保存中…" : "保存配置"}
              {!saving && <kbd className="font-sans text-2xs opacity-70">{MOD_KEY}S</kbd>}
            </button>
          </div>
        </div>
      </Collapse>
    </div>
  );
}

export function LeaveConfirmDialog({ open, saving, onCancel, onDiscard, onSaveAndLeave }: {
  open: boolean;
  saving: boolean;
  onCancel: () => void;
  onDiscard: () => void;
  onSaveAndLeave: () => Promise<void> | void;
}) {
  return (
    <Dialog open={open} onClose={onCancel} label="未保存的更改" size="sm" overlayClassName="bg-black/45 backdrop-blur-xs">
      <div className="rounded-2xl border border-[var(--border-strong)] p-5 surface-popover">
        <h2 className="text-base font-semibold text-[var(--text)]">有未保存的更改</h2>
        <p className="mt-2 text-ui text-[var(--muted)]">当前设置页的修改尚未保存，离开后这些更改将丢失。</p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onCancel} className="h-8 rounded-lg border border-[var(--border)] px-3 text-ui font-medium transition-colors hover:bg-[var(--hover)] cursor-pointer">继续编辑</button>
          <button type="button" disabled={saving} onClick={onDiscard} className="h-8 rounded-lg border border-[var(--err)] px-3 text-ui font-medium text-[var(--err)] transition-colors hover:bg-[var(--hover)] disabled:opacity-45 cursor-pointer">放弃并离开</button>
          <button type="button" disabled={saving} onClick={() => void onSaveAndLeave()} className="h-8 rounded-lg bg-[var(--brand)] px-3 text-ui font-medium text-[var(--on-solid)] transition-opacity hover:opacity-95 disabled:opacity-45 cursor-pointer">保存并离开</button>
        </div>
      </div>
    </Dialog>
  );
}
