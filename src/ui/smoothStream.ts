import { useEffect, useRef, useState } from "react";

const INITIAL_SMOOTH_MAX_CHARS = 160;
const BASE_CHARS_PER_SEC = 140;
const CATCHUP_FACTOR = 10;
const LARGE_BACKLOG_THRESHOLD = 1200;

export function advanceSmoothStreamLen(text: string, displayedLen: number, dtMs: number): number {
  const targetLen = text.length;
  if (displayedLen >= targetLen) return targetLen;
  const backlog = targetLen - displayedLen;
  if (backlog <= 2) return targetLen;
  let step: number;
  if (backlog > LARGE_BACKLOG_THRESHOLD) {
    step = Math.ceil(backlog * 0.5);
  } else {
    const dt = Math.min(Math.max(dtMs, 4), 64);
    const rate = BASE_CHARS_PER_SEC + backlog * CATCHUP_FACTOR;
    step = Math.max(1, Math.round((rate * dt) / 1000));
  }
  let nextLen = Math.min(targetLen, displayedLen + step);
  if (nextLen < targetLen) {
    const code = text.charCodeAt(nextLen - 1);
    if (code >= 0xd800 && code <= 0xdbff) nextLen += 1;
  }
  return nextLen;
}

function shouldBypassSmooth(): boolean {
  if (typeof requestAnimationFrame === "undefined") return true;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return true;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return true;
  return false;
}

interface SmoothCursor {
  key: string | undefined;
  len: number;
  prefix: string;
}

export function useSmoothStreamText(text: string, streaming: boolean, resetKey?: string): string {
  const initialLen = streaming && !shouldBypassSmooth() && text.length <= INITIAL_SMOOTH_MAX_CHARS ? 0 : text.length;
  const [cursor, setCursor] = useState<SmoothCursor>(() => ({ key: resetKey, len: initialLen, prefix: text.slice(0, initialLen) }));
  const targetTextRef = useRef(text);
  const resetKeyRef = useRef(resetKey);
  const displayedLenRef = useRef(initialLen);
  const rafIdRef = useRef<number | null>(null);
  const lastFrameAtRef = useRef(0);

  const bypass = !streaming || shouldBypassSmooth();
  const keyChanged = cursor.key !== resetKey;
  const prefixMismatch = cursor.len > text.length || (cursor.len > 0 && !text.startsWith(cursor.prefix));
  const effectiveLen = bypass
    ? text.length
    : keyChanged
      ? (text.length <= INITIAL_SMOOTH_MAX_CHARS ? 0 : text.length)
      : prefixMismatch
        ? text.length
        : cursor.len;

  useEffect(() => {
    targetTextRef.current = text;
    resetKeyRef.current = resetKey;
    const stopLoop = () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
    if (bypass) {
      stopLoop();
      displayedLenRef.current = text.length;
      if (cursor.len !== text.length || cursor.key !== resetKey) {
        setCursor({ key: resetKey, len: text.length, prefix: text });
      }
      return;
    }
    if (effectiveLen !== displayedLenRef.current) {
      displayedLenRef.current = effectiveLen;
      if (cursor.len !== effectiveLen || cursor.key !== resetKey) {
        setCursor({ key: resetKey, len: effectiveLen, prefix: text.slice(0, effectiveLen) });
      }
    }
    if (displayedLenRef.current >= text.length) {
      stopLoop();
      return;
    }
    if (rafIdRef.current !== null) return;
    lastFrameAtRef.current = performance.now();
    const tick = (now: number) => {
      rafIdRef.current = null;
      const target = targetTextRef.current;
      if (shouldBypassSmooth()) {
        displayedLenRef.current = target.length;
        setCursor({ key: resetKeyRef.current, len: target.length, prefix: target });
        return;
      }
      const dt = now - lastFrameAtRef.current;
      lastFrameAtRef.current = now;
      const nextLen = advanceSmoothStreamLen(target, displayedLenRef.current, dt);
      displayedLenRef.current = nextLen;
      setCursor({ key: resetKeyRef.current, len: nextLen, prefix: target.slice(0, nextLen) });
      if (nextLen < target.length) {
        rafIdRef.current = requestAnimationFrame(tick);
      }
    };
    rafIdRef.current = requestAnimationFrame(tick);
  }, [text, bypass, resetKey, effectiveLen, cursor.len, cursor.key]);

  useEffect(() => {
    if (!streaming || typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") return;
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      const target = targetTextRef.current;
      displayedLenRef.current = target.length;
      setCursor({ key: resetKeyRef.current, len: target.length, prefix: target });
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [streaming]);

  useEffect(() => () => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  if (effectiveLen >= text.length) return text;
  return text.slice(0, effectiveLen);
}
