import { useRef, useState } from "react";
import { IconThinking } from "../icons";
import {
  buildEffortStops, buildFluidSpectrumGradient, clampRatio, effortHint, effortIndexFromRatio,
  effortRatioForIndex, effortTone, formatEffortLabel, interpolateEffortAccent,
} from "../effortUtils";

export function EffortBadge({ effort, showAuto = false }: { effort?: string; showAuto?: boolean }) {
  if (!effort && !showAuto) return null;
  const tone = effortTone(effort);
  return (
    <span
      style={{
        color: tone.color,
        backgroundColor: tone.soft,
        boxShadow: `inset 0 0 0 1px ${tone.border}`,
      }}
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium ${showAuto ? "min-w-14" : ""}`}
    >
      <span
        style={{ backgroundColor: effort ? tone.accent : "var(--border-strong)" }}
        className="h-1.5 w-1.5 shrink-0 rounded-full"
      />
      <span>{formatEffortLabel(effort)}</span>
    </span>
  );
}

export function EffortSlider({
  value,
  options,
  onChange,
  disabled = false,
}: {
  value?: string;
  options: string[];
  onChange: (effort?: string) => void;
  disabled?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const fillMaskRef = useRef<HTMLDivElement>(null);
  const fillInnerRef = useRef<HTMLDivElement>(null);
  const thumbWrapRef = useRef<HTMLDivElement>(null);
  const thumbDotRef = useRef<HTMLSpanElement>(null);
  const dragRectRef = useRef<DOMRect | null>(null);
  const dragRatioRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [pending, setPending] = useState<{ target: string | undefined; base: string | undefined } | null>(null);

  if (pending !== null && value === pending.target) {
    setPending(null);
  }
  const effectiveValue = pending !== null ? pending.target : value;

  const stops = buildEffortStops(options);
  const rawCommitted = stops.findIndex((item) => item === effectiveValue);
  const committedIndex = rawCommitted >= 0 ? rawCommitted : 0;
  const dragging = dragIndex !== null;
  const activeIndex = dragging ? dragIndex : committedIndex;
  const visualRatio = dragging && dragRatioRef.current !== null
    ? dragRatioRef.current
    : effortRatioForIndex(committedIndex, stops.length);
  const previewEffort = stops[activeIndex];
  const tone = effortTone(previewEffort);
  const spectrum = buildFluidSpectrumGradient(options);
  const thumbAccent = interpolateEffortAccent(visualRatio, options);
  const shimmerOpacity = tone.tier === "auto" ? 0 : tone.tier === "low" ? 0.25 : tone.tier === "medium" ? 0.35 : tone.tier === "high" ? 0.45 : 0.55;

  function applyVisualRatio(ratio: number) {
    const r = clampRatio(ratio);
    if (fillMaskRef.current) fillMaskRef.current.style.transform = `translate3d(${(r - 1) * 100}%, 0, 0)`;
    if (fillInnerRef.current) fillInnerRef.current.style.transform = `translate3d(${(1 - r) * 100}%, 0, 0)`;
    if (thumbWrapRef.current) thumbWrapRef.current.style.transform = `translate3d(${r * 100}%, 0, 0)`;
    if (thumbDotRef.current) thumbDotRef.current.style.borderColor = interpolateEffortAccent(r, options);
  }

  function ratioFromClientX(clientX: number, rect = dragRectRef.current ?? trackRef.current?.getBoundingClientRect() ?? null): number {
    if (!rect || rect.width <= 0) return effortRatioForIndex(committedIndex, stops.length);
    return clampRatio((clientX - rect.left) / rect.width);
  }

  function commitIndex(nextIndex: number) {
    const bounded = Math.max(0, Math.min(stops.length - 1, nextIndex));
    const nextEffort = stops[bounded];
    if (nextEffort === effectiveValue) return;
    if (nextEffort !== value) {
      setPending({ target: nextEffort, base: value });
      onChange(nextEffort);
    } else {
      setPending(null);
      onChange(nextEffort);
    }
  }

  return (
    <div ref={rootRef} className="space-y-2 select-none" data-dragging={dragging ? "true" : undefined}>
      <div className="flex h-6 min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <IconThinking size={14} className="shrink-0" style={{ color: tone.color }} />
          <span className="shrink-0 text-xs font-medium text-[var(--text)]">思考强度</span>
          <span className="min-w-0 truncate text-xs text-[var(--muted)]">· {effortHint(previewEffort)}</span>
        </div>
        <EffortBadge effort={previewEffort} showAuto />
      </div>

      <div
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label="拖动调节思考强度"
        aria-disabled={disabled}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, stops.length - 1)}
        aria-valuenow={activeIndex}
        aria-valuetext={`${formatEffortLabel(previewEffort)}（${effortHint(previewEffort)}）`}
        onPointerDown={(event) => {
          if (disabled || (event.pointerType === "mouse" && event.button !== 0)) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          if (rootRef.current) rootRef.current.dataset.dragging = "true";
          const rect = trackRef.current?.getBoundingClientRect() ?? null;
          dragRectRef.current = rect;
          const nextRatio = ratioFromClientX(event.clientX, rect);
          dragRatioRef.current = nextRatio;
          setDragIndex(effortIndexFromRatio(nextRatio, stops.length));
          applyVisualRatio(nextRatio);
        }}
        onPointerMove={(event) => {
          if (disabled || !dragging || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const nextRatio = ratioFromClientX(event.clientX, dragRectRef.current);
          dragRatioRef.current = nextRatio;
          if (rafRef.current === null) {
            rafRef.current = window.requestAnimationFrame(() => {
              rafRef.current = null;
              if (dragRatioRef.current !== null) applyVisualRatio(dragRatioRef.current);
            });
          }
          const nextIdx = effortIndexFromRatio(nextRatio, stops.length);
          if (nextIdx !== dragIndex) setDragIndex(nextIdx);
        }}
        onPointerUp={(event) => {
          if (!dragging) return;
          if (rafRef.current !== null) {
            window.cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
          }
          const finalRatio = ratioFromClientX(event.clientX, dragRectRef.current);
          dragRectRef.current = null;
          dragRatioRef.current = null;
          if (rootRef.current) delete rootRef.current.dataset.dragging;
          const targetIdx = effortIndexFromRatio(finalRatio, stops.length);
          setDragIndex(null);
          commitIndex(targetIdx);
          const snappedRatio = effortRatioForIndex(targetIdx, stops.length);
          window.requestAnimationFrame(() => applyVisualRatio(snappedRatio));
        }}
        onPointerCancel={() => {
          if (rafRef.current !== null) {
            window.cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
          }
          dragRectRef.current = null;
          dragRatioRef.current = null;
          if (rootRef.current) delete rootRef.current.dataset.dragging;
          setDragIndex(null);
          const snappedRatio = effortRatioForIndex(committedIndex, stops.length);
          window.requestAnimationFrame(() => applyVisualRatio(snappedRatio));
        }}
        onKeyDown={(event) => {
          if (disabled) return;
          if (event.key === "ArrowRight" || event.key === "ArrowUp") {
            event.preventDefault();
            event.stopPropagation();
            commitIndex(committedIndex + 1);
          } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
            event.preventDefault();
            event.stopPropagation();
            commitIndex(committedIndex - 1);
          } else if (event.key === "Home") {
            event.preventDefault();
            event.stopPropagation();
            commitIndex(0);
          } else if (event.key === "End") {
            event.preventDefault();
            event.stopPropagation();
            commitIndex(stops.length - 1);
          }
        }}
        className={`group relative flex h-7 items-center rounded-lg px-2 touch-none focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] ${disabled ? "opacity-45 cursor-not-allowed" : dragging ? "cursor-grabbing" : "cursor-grab"}`}
      >
        <div
          ref={trackRef}
          className="relative h-3 w-full rounded-full bg-[var(--panel-alt)] ring-1 ring-[var(--border)] transition-shadow duration-200"
        >
          {stops.map((stop, idx) => {
            if (idx === 0 || idx === stops.length - 1) return null;
            const stopRatio = effortRatioForIndex(idx, stops.length);
            const covered = visualRatio >= stopRatio - 0.025;
            return (
              <span
                key={stop ?? idx}
                style={{ left: `${stopRatio * 100}%` }}
                className={`pointer-events-none absolute top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--border-strong)] transition-opacity duration-120 ${covered ? "opacity-0" : "opacity-65"}`}
              />
            );
          })}

          <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-full">
            <div
              ref={fillMaskRef}
              style={{ transform: `translate3d(${(visualRatio - 1) * 100}%, 0, 0)` }}
              className="effort-gpu-slide absolute inset-0 overflow-hidden rounded-full"
            >
              <div
                ref={fillInnerRef}
                style={{
                  background: spectrum,
                  transform: `translate3d(${(1 - visualRatio) * 100}%, 0, 0)`,
                }}
                className="effort-gpu-slide absolute inset-0"
              >
                <span className="effort-fluid-sheen transition-opacity duration-200" style={{ opacity: shimmerOpacity }} />
                <span className="effort-fluid-glint transition-opacity duration-200" style={{ opacity: shimmerOpacity }} />
                <span className="effort-fluid-glass" />
              </div>
            </div>
          </div>

          <div
            ref={thumbWrapRef}
            style={{ transform: `translate3d(${visualRatio * 100}%, 0, 0)` }}
            className="effort-gpu-slide pointer-events-none absolute inset-0 z-10"
          >
            <span
              ref={thumbDotRef}
              style={{
                borderColor: thumbAccent,
                boxShadow: dragging
                  ? "0 0 0 3px var(--brand-glow), var(--shadow-popover)"
                  : "var(--shadow-popover)",
              }}
              className={`absolute left-0 top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 bg-[var(--panel)] transition-transform duration-150 ease-out ${dragging ? "scale-110" : "group-hover:scale-105"}`}
            />
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between gap-1 px-0.5">
        {stops.map((stop, idx) => {
          const active = idx === activeIndex;
          const stopTone = effortTone(stop);
          return (
            <button
              key={stop ?? "auto"}
              type="button"
              disabled={disabled}
              onClick={() => { if (!disabled) commitIndex(idx); }}
              style={active ? { color: stopTone.color } : undefined}
              className={`rounded-md px-1.5 py-0.5 text-xs cursor-pointer disabled:cursor-not-allowed ${active ? "font-semibold bg-[var(--hover)]" : "text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
            >
              {formatEffortLabel(stop)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
