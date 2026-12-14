import { useCallback, useRef, useSyncExternalStore } from "react";

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

export function useStoreSelector<S, T>(
  subscribe: (listener: () => void) => () => void,
  getSnapshot: () => S,
  selector: (state: S) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const cacheRef = useRef<{ has: boolean; value: T }>({ has: false, value: undefined as T });
  const getSelection = useCallback(() => {
    const next = selector(getSnapshot());
    if (cacheRef.current.has && isEqual(cacheRef.current.value, next)) return cacheRef.current.value;
    cacheRef.current = { has: true, value: next };
    return next;
  }, [getSnapshot, selector, isEqual]);
  return useSyncExternalStore(subscribe, getSelection, getSelection);
}

const clockBuckets = new Map<number, { listeners: Set<() => void>; timer?: ReturnType<typeof setInterval>; now: number }>();

export function subscribeNowTick(intervalMs: number, listener: () => void): () => void {
  let bucket = clockBuckets.get(intervalMs);
  if (!bucket) {
    bucket = { listeners: new Set(), now: Date.now() };
    clockBuckets.set(intervalMs, bucket);
  }
  bucket.listeners.add(listener);
  if (bucket.listeners.size === 1 && bucket.timer === undefined) {
    bucket.now = Date.now();
    const b = bucket;
    b.timer = globalThis.setInterval(() => {
      b.now = Date.now();
      for (const fn of b.listeners) fn();
    }, intervalMs);
  }
  return () => {
    const current = clockBuckets.get(intervalMs);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0 && current.timer !== undefined) {
      globalThis.clearInterval(current.timer);
      current.timer = undefined;
      clockBuckets.delete(intervalMs);
    }
  };
}

export function getNowTickSnapshot(intervalMs: number): number {
  return clockBuckets.get(intervalMs)?.now ?? Date.now();
}

export function activeNowTickBuckets(): number {
  return clockBuckets.size;
}

const noopUnsubscribe = () => {};

export function useNowTick(active: boolean, intervalMs = 500): number {
  const frozenRef = useRef<number | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => (active ? subscribeNowTick(intervalMs, listener) : noopUnsubscribe),
    [active, intervalMs],
  );
  const getSnapshot = useCallback(() => {
    if (!active) {
      if (frozenRef.current === null) frozenRef.current = Date.now();
      return frozenRef.current;
    }
    frozenRef.current = null;
    return getNowTickSnapshot(intervalMs);
  }, [active, intervalMs]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((listener: () => void) => {
    const mql = window.matchMedia(query);
    mql.addEventListener("change", listener);
    return () => mql.removeEventListener("change", listener);
  }, [query]);
  const getSnapshot = useCallback(() => window.matchMedia(query).matches, [query]);
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
