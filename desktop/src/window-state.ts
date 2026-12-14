import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized?: boolean;
}

export interface RectLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function defaultWindowSize(workArea: { width: number; height: number }): { width: number; height: number } {
  const width = Math.min(clamp(Math.round(workArea.width * 0.82), 1200, 1920), Math.max(960, workArea.width - 64));
  const height = Math.min(clamp(Math.round(workArea.height * 0.86), 700, 1280), Math.max(640, workArea.height - 64));
  return { width, height };
}

export function parseWindowState(raw: unknown): WindowState | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const { width, height, x, y, maximized } = value;
  if (typeof width !== "number" || !Number.isInteger(width) || width < 400 || width > 7680) return undefined;
  if (typeof height !== "number" || !Number.isInteger(height) || height < 300 || height > 4320) return undefined;
  const state: WindowState = { width, height };
  if (x !== undefined) {
    if (typeof x !== "number" || !Number.isFinite(x)) return undefined;
    state.x = x;
  }
  if (y !== undefined) {
    if (typeof y !== "number" || !Number.isFinite(y)) return undefined;
    state.y = y;
  }
  if (maximized !== undefined) {
    if (typeof maximized !== "boolean") return undefined;
    state.maximized = maximized;
  }
  return state;
}

export function intersectsWorkArea(state: { x: number; y: number; width: number; height: number }, areas: RectLike[]): boolean {
  return areas.some((area) => {
    const overlapX = Math.min(state.x + state.width, area.x + area.width) - Math.max(state.x, area.x);
    const overlapY = Math.min(state.y + state.height, area.y + area.height) - Math.max(state.y, area.y);
    return overlapX >= 100 && overlapY >= 80;
  });
}

export function readWindowStateFile(path: string): WindowState | undefined {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    return parseWindowState(JSON.parse(content));
  } catch {
    return undefined;
  }
}

export function writeWindowStateFile(path: string, state: WindowState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export function resolveWindowState(
  saved: WindowState | undefined,
  workAreas: RectLike[],
  primaryArea: { width: number; height: number },
): WindowState {
  if (saved) {
    const hasPosition = saved.x !== undefined && saved.y !== undefined;
    if (!hasPosition || intersectsWorkArea({ x: saved.x as number, y: saved.y as number, width: saved.width, height: saved.height }, workAreas)) {
      return saved;
    }
  }
  return defaultWindowSize(primaryArea);
}
