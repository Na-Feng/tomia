import {
  cloneElement, Component, useEffect, useLayoutEffect, useRef, useState,
  type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode, type Ref, type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { IconCheck, IconSectionClosed, IconSectionOpen } from "../icons";
import { openExternalUrl } from "../desktop";
import { buildFeedbackIssueUrl, exportDiagnosticBundle, reportClientError } from "../diagnostics";
import { resolvePopoverPlacement } from "../popoverPlacement";

type Side = "top" | "bottom";
type Align = "start" | "end" | "center";
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
const layers: symbol[] = [];

export type DialogSize = "sm" | "md" | "lg" | "auto";
const DIALOG_WIDTH: Record<Exclude<DialogSize, "auto">, string> = {
  sm: "min(384px, calc(100vw - 32px))",
  md: "min(540px, calc(100vw - 32px))",
  lg: "min(768px, calc(100vw - 32px))",
};

export function hasOpenLayer(): boolean {
  return layers.length > 0;
}

export function usePresence(open: boolean, exitMs: number): { mounted: boolean; closing: boolean } {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) { setMounted(true); return; }
    const timer = window.setTimeout(() => setMounted(false), exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs]);
  return { mounted: open || mounted, closing: !open && mounted };
}

function useLayer(active: boolean, onEscape: () => void): void {
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => {
    if (!active) return;
    const id = Symbol("layer");
    layers.push(id);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || layers.at(-1) !== id) return;
      e.preventDefault();
      e.stopPropagation();
      escape.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      layers.splice(layers.indexOf(id), 1);
    };
  }, [active]);
}

function useOutsidePointer(active: boolean, refs: Array<RefObject<HTMLElement | null>>, onOutside: () => void): void {
  const handler = useRef(onOutside);
  handler.current = onOutside;
  const refsRef = useRef(refs);
  refsRef.current = refs;
  useEffect(() => {
    if (!active) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (refsRef.current.some((ref) => ref.current?.contains(target))) return;
      handler.current();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [active]);
}

export interface AnchorPoint {
  x: number;
  y: number;
}

function usePlacement(
  active: boolean, anchorRef: RefObject<HTMLElement | null> | undefined, anchorPoint: AnchorPoint | null | undefined, panelRef: RefObject<HTMLElement | null>,
  side: Side, align: Align, offset: number, matchWidth = false, maxHeight?: number,
): { style: CSSProperties; side: Side } {
  const [place, setPlace] = useState<{ top: number; left: number; width?: number; side: Side; maxHeight: number } | null>(null);
  const pointX = anchorPoint?.x;
  const pointY = anchorPoint?.y;
  useLayoutEffect(() => {
    if (!active) { setPlace(null); return; }
    const update = () => {
      const panel = panelRef.current;
      if (!panel) return;
      let a: { left: number; right: number; top: number; bottom: number; width: number };
      if (pointX !== undefined && pointY !== undefined) {
        a = { left: pointX, right: pointX, top: pointY, bottom: pointY, width: 0 };
      } else {
        const anchor = anchorRef?.current;
        if (!anchor) return;
        const rect = anchor.getBoundingClientRect();
        a = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width };
      }
      setPlace(resolvePopoverPlacement({
        anchor: a,
        panel: { width: panel.offsetWidth, height: panel.offsetHeight },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        side,
        align,
        offset,
        matchWidth,
        ...(maxHeight !== undefined ? { maxHeight } : {}),
      }));
    };
    update();
    const observer = new ResizeObserver(update);
    if (panelRef.current) observer.observe(panelRef.current);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [active, anchorRef, pointX, pointY, panelRef, side, align, offset, matchWidth, maxHeight]);
  const finalSide = place?.side ?? side;
  return {
    side: finalSide,
    style: {
      position: "fixed",
      top: place?.top ?? -9999,
      left: place?.left ?? -9999,
      ...(place?.width ? { width: place.width } : {}),
      ...(place ? { maxHeight: place.maxHeight } : {}),
      transformOrigin: `${finalSide === "top" ? "bottom" : "top"} ${align === "start" ? "left" : align === "end" ? "right" : "center"}`,
      ["--pop-y" as string]: finalSide === "top" ? "4px" : "-4px",
    },
  };
}

function focusInto(panel: HTMLElement | null): void {
  if (!panel) return;
  const target = panel.querySelector<HTMLElement>("[data-autofocus]") ?? panel.querySelector<HTMLElement>(FOCUSABLE) ?? panel;
  target.focus({ preventScroll: true });
}

export function Popover({
  open, onClose, anchorRef, anchorPoint, children, side = "bottom", align = "start", offset = 6, matchWidth = false, autoFocus = true, maxHeight, className = "",
}: {
  open: boolean;
  onClose: () => void;
  anchorRef?: RefObject<HTMLElement | null>;
  anchorPoint?: AnchorPoint | null;
  children: ReactNode;
  side?: Side;
  align?: "start" | "end";
  offset?: number;
  matchWidth?: boolean;
  autoFocus?: boolean;
  maxHeight?: number;
  className?: string;
}) {
  const { mounted, closing } = usePresence(open, 120);
  const panelRef = useRef<HTMLDivElement>(null);
  const placement = usePlacement(mounted, anchorRef, anchorPoint, panelRef, side, align, offset, matchWidth, maxHeight);
  useLayer(open, onClose);
  useOutsidePointer(open, !anchorPoint && anchorRef ? [panelRef, anchorRef] : [panelRef], onClose);

  useEffect(() => {
    if (!open || !autoFocus) return;
    focusInto(panelRef.current);
    return () => {
      const activeEl = document.activeElement;
      if (!anchorPoint && anchorRef && (!activeEl || activeEl === document.body || panelRef.current?.contains(activeEl))) anchorRef.current?.focus({ preventScroll: true });
    };
  }, [open, autoFocus, anchorRef, anchorPoint]);

  if (!mounted) return null;
  return createPortal(
    <div
      ref={panelRef}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      style={placement.style}
      className={`z-50 surface-popover rounded-xl border border-[var(--border-strong)] ${closing ? "pointer-events-none animate-pop-out" : "animate-pop-in"} ${className}`}
    >
      {children}
    </div>,
    document.body,
  );
}

export interface MenuItem {
  key: string;
  label: ReactNode;
  hint?: string;
  icon?: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  keepOpen?: boolean;
  separator?: boolean;
}

export function Menu({
  open, onClose, anchorRef, anchorPoint, items, side = "bottom", align = "start", className = "w-44",
}: {
  open: boolean;
  onClose: () => void;
  anchorRef?: RefObject<HTMLElement | null>;
  anchorPoint?: AnchorPoint | null;
  items: MenuItem[];
  side?: Side;
  align?: "start" | "end";
  className?: string;
}) {
  const [active, setActive] = useState(-1);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setActive(-1);
  }

  function move(delta: number) {
    const enabled = items.map((item, idx) => item.disabled ? -1 : idx).filter((idx) => idx >= 0);
    if (enabled.length === 0) return;
    const pos = enabled.indexOf(active);
    const next = pos < 0 ? (delta > 0 ? 0 : enabled.length - 1) : (pos + delta + enabled.length) % enabled.length;
    setActive(enabled[next] ?? -1);
  }

  function select(item: MenuItem) {
    if (item.disabled) return;
    item.onSelect();
    if (!item.keepOpen) onClose();
  }

  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const item = items[active];
      if (item) select(item);
    } else if (e.key === "Tab") onClose();
  }

  return (
    <Popover open={open} onClose={onClose} anchorRef={anchorRef} anchorPoint={anchorPoint} side={side} align={anchorPoint ? "start" : align} offset={anchorPoint ? 2 : 6} className={`p-1 ${className}`}>
      <div role="menu" tabIndex={-1} data-autofocus onKeyDown={onKeyDown} className="outline-none">
        {items.map((item, idx) => (
          <div key={item.key}>
            {item.separator && idx > 0 && <div role="separator" className="my-1 border-t border-[var(--border)]" />}
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              disabled={item.disabled}
              onPointerEnter={() => setActive(idx)}
              onClick={() => select(item)}
              className={`flex h-8 w-full items-center gap-2 rounded-lg px-3 text-left text-ui transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${idx === active ? "surface-selected" : ""} ${item.danger ? "text-[var(--err)]" : "text-[var(--text)]"}`}
            >
              {item.icon && <span className={`flex shrink-0 items-center ${item.danger ? "text-[var(--err)]" : "text-[var(--muted)]"}`}>{item.icon}</span>}
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.hint && <span className="shrink-0 text-xs text-[var(--muted)]">{item.hint}</span>}
              {item.checked && <IconCheck size={14} className="shrink-0 text-[var(--brand)]" />}
            </button>
          </div>
        ))}
      </div>
    </Popover>
  );
}

export function Dialog({
  open, onClose, children, label, placement = "center", size, className = "", overlayClassName = "bg-black/40",
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  label: string;
  placement?: "center" | "left" | "right";
  className?: string;
  overlayClassName?: string;
  size?: DialogSize;
}) {
  const { mounted, closing } = usePresence(open, 160);
  const panelRef = useRef<HTMLDivElement>(null);
  useLayer(open, onClose);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    focusInto(panelRef.current);
    return () => {
      document.body.style.overflow = overflow;
      previous?.focus?.({ preventScroll: true });
    };
  }, [open]);

  function trapTab(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Tab" || !panelRef.current) return;
    const nodes = [...panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((node) => node.offsetParent !== null);
    if (nodes.length === 0) { e.preventDefault(); return; }
    const first = nodes[0]!;
    const last = nodes.at(-1)!;
    if (e.shiftKey && (document.activeElement === first || document.activeElement === panelRef.current)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  if (!mounted) return null;
  const layout = placement === "center" ? "items-center justify-center p-4" : placement === "left" ? "justify-start" : "justify-end";
  const motion = placement === "center"
    ? (closing ? "animate-dialog-out" : "animate-dialog-in")
    : placement === "left"
      ? (closing ? "animate-drawer-left-out" : "animate-drawer-left-in")
      : (closing ? "animate-drawer-right-out" : "animate-drawer-right-in");
  return createPortal(
    <div onClick={(e) => e.stopPropagation()} className={`dialog-layer fixed inset-0 z-50 flex ${layout} ${closing ? "pointer-events-none" : ""}`}>
      <div className={`absolute inset-0 ${overlayClassName} ${closing ? "animate-fade-out" : "animate-fade-in"}`} onClick={onClose} />
      <div ref={panelRef} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} onKeyDown={trapTab} style={size && size !== "auto" ? { width: DIALOG_WIDTH[size] } : undefined} className={`relative outline-none ${motion} ${className}`}>
        {children}
      </div>
    </div>,
    document.body,
  );
}

let lastTooltipHiddenAt = 0;

type TriggerProps = {
  ref?: Ref<HTMLElement>;
  onPointerEnter?: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerDown?: (e: React.PointerEvent<HTMLElement>) => void;
  onFocus?: (e: React.FocusEvent<HTMLElement>) => void;
  onBlur?: (e: React.FocusEvent<HTMLElement>) => void;
};


export class ErrorBoundary extends Component<
  { children: ReactNode; label?: string },
  { error: string | null; errorId: string | null; exporting: boolean }
> {
  state = { error: null as string | null, errorId: null as string | null, exporting: false };
  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  componentDidCatch(error: unknown): void {
    console.error("render crash:", error);
    const err = error instanceof Error ? error : undefined;
    const errorId = reportClientError({
      source: "error_boundary",
      message: err?.message ?? String(error),
      stack: err?.stack,
      label: this.props.label,
    });
    this.setState({ errorId });
  }
  private handleExport = (): void => {
    this.setState({ exporting: true });
    void exportDiagnosticBundle().catch(() => undefined).finally(() => this.setState({ exporting: false }));
  };
  private handleFeedback = (): void => {
    openExternalUrl(buildFeedbackIssueUrl({
      errorId: this.state.errorId ?? undefined,
      errorSummary: `${this.props.label ? `[${this.props.label}] ` : ""}${this.state.error ?? ""}`,
    }));
  };
  render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <div className="max-w-lg text-sm text-[var(--err)]">界面渲染出错{this.props.label ? `（${this.props.label}）` : ""}：{this.state.error}</div>
          {this.state.errorId && (
            <div className="font-mono text-xs text-[var(--muted)]">错误编号：{this.state.errorId}（已写入本地错误日志）</div>
          )}
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => this.setState({ error: null, errorId: null })}
              className="h-8 rounded-lg bg-[var(--brand)] px-3 text-ui font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 cursor-pointer"
            >
              重试渲染
            </button>
            <button
              type="button"
              disabled={this.state.exporting}
              onClick={this.handleExport}
              className="h-8 rounded-lg border border-[var(--border)] px-3 text-ui text-[var(--text)] transition-colors hover:bg-[var(--hover)] disabled:opacity-50 cursor-pointer"
            >
              {this.state.exporting ? "导出中…" : "导出诊断包"}
            </button>
            <button
              type="button"
              onClick={this.handleFeedback}
              className="h-8 rounded-lg border border-[var(--border)] px-3 text-ui text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              反馈问题
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function Tooltip({ content, shortcut, side = "top", children }: { content?: ReactNode; shortcut?: string; side?: Side; children: ReactElement<TriggerProps> }) {
  const triggerRef = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const { mounted, closing } = usePresence(open, 120);
  const placement = usePlacement(mounted, triggerRef, null, tipRef, side, "center", 6);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  if (!content) return children;
  const props = children.props;

  function show() {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(true), Date.now() - lastTooltipHiddenAt < 300 ? 0 : 500);
  }

  function hide() {
    window.clearTimeout(timer.current);
    setOpen((was) => {
      if (was) lastTooltipHiddenAt = Date.now();
      return false;
    });
  }

  const trigger = cloneElement(children, {
    ref: (node: HTMLElement | null) => {
      triggerRef.current = node;
      const ref = props.ref;
      if (typeof ref === "function") ref(node);
      else if (ref) (ref as { current: HTMLElement | null }).current = node;
    },
    onPointerEnter: (e) => { props.onPointerEnter?.(e); if (e.pointerType !== "touch") show(); },
    onPointerLeave: (e) => { props.onPointerLeave?.(e); hide(); },
    onPointerDown: (e) => { props.onPointerDown?.(e); hide(); },
    onFocus: (e) => { props.onFocus?.(e); if (e.currentTarget.matches(":focus-visible")) show(); },
    onBlur: (e) => { props.onBlur?.(e); hide(); },
  });

  return (
    <>
      {trigger}
      {mounted && createPortal(
        <div
          ref={tipRef}
          role="tooltip"
          style={placement.style}
          className={`pointer-events-none z-[60] flex h-6 items-center gap-2 whitespace-nowrap rounded-md bg-[var(--accent)] px-2 text-xs text-[var(--on-solid)] ${closing ? "animate-pop-out" : "animate-pop-in"}`}
        >
          <span>{content}</span>
          {shortcut && <kbd className="rounded-md bg-[var(--on-solid)]/15 px-1 font-mono text-2xs">{shortcut}</kbd>}
        </div>,
        document.body,
      )}
    </>
  );
}

export function Collapse({ open, children, className = "" }: { open: boolean; children: ReactNode; className?: string }) {
  const { mounted } = usePresence(open, 220);
  const [expanded, setExpanded] = useState(open);
  useEffect(() => {
    if (!open) { setExpanded(false); return; }
    let second = 0;
    const first = window.requestAnimationFrame(() => { second = window.requestAnimationFrame(() => setExpanded(true)); });
    return () => { window.cancelAnimationFrame(first); window.cancelAnimationFrame(second); };
  }, [open]);
  return (
    <div inert={!open} style={{ gridTemplateRows: expanded ? "1fr" : "0fr" }} className={`grid min-w-0 max-w-full transition-[grid-template-rows] duration-220 ease-out ${className}`}>
      <div className="min-h-0 min-w-0 overflow-hidden">{mounted && children}</div>
    </div>
  );
}

export function CollapseCaret({ open, size = 12 }: { open: boolean; size?: 12 | 14 }) {
  return open ? <IconSectionClosed size={size} className="shrink-0" /> : <IconSectionOpen size={size} className="shrink-0" />;
}

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const MOD_KEY = isMac ? "⌘" : "Ctrl+";
