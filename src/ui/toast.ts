export type ToastTone = "info" | "ok" | "warn" | "err";

export interface ToastAction {
  label: string;
  onClick: () => void | Promise<void>;
}

export interface ToastItem {
  id: string;
  tone: ToastTone;
  message: string;
  action?: ToastAction;
}

type Listener = () => void;

let toasts: ToastItem[] = [];
let seq = 0;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeToasts(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getToastsSnapshot(): ToastItem[] {
  return toasts;
}

export function dismissToast(id: string): void {
  const timer = timers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(id);
  }
  const next = toasts.filter((item) => item.id !== id);
  if (next.length !== toasts.length) {
    toasts = next;
    emit();
  }
}

export function pushToast(message: string, tone: ToastTone = "info", durationMs = 2600, action?: ToastAction): string {
  const trimmed = message.trim();
  if (!trimmed) return "";
  const duplicate = !action ? toasts.find((item) => item.tone === tone && item.message === trimmed && !item.action) : undefined;
  if (duplicate) {
    const existingTimer = timers.get(duplicate.id);
    if (existingTimer !== undefined) clearTimeout(existingTimer);
    timers.set(duplicate.id, setTimeout(() => dismissToast(duplicate.id), durationMs));
    return duplicate.id;
  }
  const id = `toast-${++seq}`;
  const next = [...toasts, { id, tone, message: trimmed, ...(action ? { action } : {}) }];
  while (next.length > 4) {
    const dropped = next.shift();
    if (dropped) {
      const timer = timers.get(dropped.id);
      if (timer !== undefined) {
        clearTimeout(timer);
        timers.delete(dropped.id);
      }
    }
  }
  toasts = next;
  timers.set(id, setTimeout(() => dismissToast(id), durationMs));
  emit();
  return id;
}

export function clearToasts(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  if (toasts.length > 0) {
    toasts = [];
    emit();
  }
}
