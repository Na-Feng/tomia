import { useSyncExternalStore } from "react";
import { IconCheck, IconClose, IconFailed, IconInfo, IconWarning } from "../icons";
import { dismissToast, getToastsSnapshot, subscribeToasts, type ToastTone } from "../toast";

function toneIcon(tone: ToastTone) {
  const cls = tone === "ok" ? "bg-[var(--ok-soft)]" : tone === "warn" ? "bg-[var(--warn-soft)]" : tone === "err" ? "bg-[var(--err-soft)]" : "bg-[var(--link-soft)]";
  const icon = tone === "ok" ? <IconCheck size={14} className="shrink-0 text-[var(--ok)]" /> : tone === "warn" ? <IconWarning size={14} className="shrink-0 text-[var(--warn)]" /> : tone === "err" ? <IconFailed size={14} className="shrink-0 text-[var(--err)]" /> : <IconInfo size={14} className="shrink-0 text-[var(--link)]" />;
  return <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${cls}`}>{icon}</span>;
}

export function ToastViewport() {
  const items = useSyncExternalStore(subscribeToasts, getToastsSnapshot, getToastsSnapshot);
  if (items.length === 0) return null;
  return (
    <div aria-live="polite" className="pointer-events-none fixed bottom-4 right-4 z-50 flex max-w-sm flex-col gap-2">
      {items.map((item) => (
        <div
          key={item.id}
          role="status"
          className="pointer-events-auto flex items-center gap-2 rounded-xl border border-[var(--border)] px-3 py-2 text-xs text-[var(--text)] surface-popover animate-pop-in"
        >
          {toneIcon(item.tone)}
          <span className="min-w-0 flex-1 break-words">{item.message}</span>
          {item.action && (
            <button
              type="button"
              onClick={() => {
                const fn = item.action!.onClick;
                dismissToast(item.id);
                void fn();
              }}
              className="shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--panel-alt)] px-2 py-0.5 text-xs font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
            >
              {item.action.label}
            </button>
          )}
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => dismissToast(item.id)}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}
