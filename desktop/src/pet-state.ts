export type PetMood = "idle" | "running" | "waiting" | "done" | "error" | "offline";

export interface PetStatusSnapshot {
  runningCount: number;
  waitingCount: number;
  unreadCount: number;
  errorCount: number;
  headline?: string;
  targetThreadId?: string;
  targetTitle?: string;
  restarting?: boolean;
  disconnected?: boolean;
}

export interface PetPref {
  enabled: boolean;
  quiet: boolean;
  alwaysOnTop: boolean;
  x?: number;
  y?: number;
}

export interface PetViewState {
  mood: PetMood;
  resolvedTheme: "light" | "dark";
  quiet: boolean;
  badgeText?: string;
  bubbleTitle?: string;
  bubbleDetail?: string;
  targetThreadId?: string;
  showBubble: boolean;
  seq: number;
  targetSourceId?: number;
}

export interface PetRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const PET_WINDOW_WIDTH = 204;
export const PET_WINDOW_HEIGHT = 172;
export const PET_SNAP_THRESHOLD = 28;
export const PET_EDGE_MARGIN = 14;

export const DEFAULT_PET_PREF: PetPref = {
  enabled: true,
  quiet: false,
  alwaysOnTop: true,
};

export function parsePetPref(raw: unknown): PetPref {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_PET_PREF };
  const record = raw as Record<string, unknown>;
  const pref: PetPref = {
    enabled: typeof record.enabled === "boolean" ? record.enabled : true,
    quiet: typeof record.quiet === "boolean" ? record.quiet : false,
    alwaysOnTop: typeof record.alwaysOnTop === "boolean" ? record.alwaysOnTop : true,
  };
  if (typeof record.x === "number" && Number.isFinite(record.x)) pref.x = Math.round(record.x);
  if (typeof record.y === "number" && Number.isFinite(record.y)) pref.y = Math.round(record.y);
  return pref;
}

export function sanitizePetStatus(raw: unknown): PetStatusSnapshot | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(999, Math.trunc(value)) : 0);
  const str = (value: unknown, max: number) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);
  const headline = str(r.headline, 60);
  const targetThreadId = str(r.targetThreadId, 128);
  const targetTitle = str(r.targetTitle, 40);
  return {
    runningCount: num(r.runningCount),
    waitingCount: num(r.waitingCount),
    unreadCount: num(r.unreadCount),
    errorCount: num(r.errorCount),
    ...(headline ? { headline } : {}),
    ...(targetThreadId ? { targetThreadId } : {}),
    ...(targetTitle ? { targetTitle } : {}),
    ...(typeof r.disconnected === "boolean" ? { disconnected: r.disconnected } : {}),
  };
}

export function derivePetViewState(
  snapshot: PetStatusSnapshot,
  opts: { resolvedTheme: "light" | "dark"; quiet: boolean; seq: number; justDone?: boolean },
): PetViewState {
  const base = {
    resolvedTheme: opts.resolvedTheme,
    quiet: opts.quiet,
    ...(snapshot.targetThreadId ? { targetThreadId: snapshot.targetThreadId } : {}),
    seq: opts.seq,
  };

  if (snapshot.restarting) {
    return { ...base, mood: "offline", bubbleTitle: "引擎重启中…", showBubble: !opts.quiet };
  }
  if (snapshot.disconnected) {
    return { ...base, mood: "offline", bubbleTitle: "连接已断开", showBubble: !opts.quiet };
  }
  if (snapshot.waitingCount > 0) {
    return {
      ...base,
      mood: "waiting",
      badgeText: String(snapshot.waitingCount),
      bubbleTitle: snapshot.waitingCount > 1 ? `${snapshot.waitingCount} 项待处理` : "需要你确认",
      ...(snapshot.targetTitle ? { bubbleDetail: snapshot.targetTitle } : snapshot.headline ? { bubbleDetail: snapshot.headline } : {}),
      showBubble: !opts.quiet,
    };
  }
  if (snapshot.errorCount > 0) {
    return {
      ...base,
      mood: "error",
      badgeText: "!",
      bubbleTitle: snapshot.errorCount > 1 ? `${snapshot.errorCount} 个任务异常` : "执行遇到异常",
      ...(snapshot.targetTitle ? { bubbleDetail: snapshot.targetTitle } : {}),
      showBubble: !opts.quiet,
    };
  }
  if (opts.justDone) {
    return {
      ...base,
      mood: "done",
      ...(snapshot.unreadCount > 0 ? { badgeText: String(snapshot.unreadCount) } : {}),
      bubbleTitle: "任务已完成",
      ...(snapshot.targetTitle ? { bubbleDetail: snapshot.targetTitle } : {}),
      showBubble: !opts.quiet,
    };
  }
  if (snapshot.runningCount > 0) {
    return {
      ...base,
      mood: "running",
      badgeText: String(snapshot.runningCount),
      bubbleTitle: snapshot.runningCount > 1 ? `${snapshot.runningCount} 个任务运行中` : "工作中",
      ...(snapshot.headline ? { bubbleDetail: snapshot.headline } : snapshot.targetTitle ? { bubbleDetail: snapshot.targetTitle } : {}),
      showBubble: !opts.quiet,
    };
  }
  if (snapshot.unreadCount > 0) {
    return {
      ...base,
      mood: "done",
      badgeText: String(snapshot.unreadCount),
      bubbleTitle: `${snapshot.unreadCount} 条未读完成`,
      ...(snapshot.targetTitle ? { bubbleDetail: snapshot.targetTitle } : {}),
      showBubble: !opts.quiet,
    };
  }
  return {
    ...base,
    mood: "idle",
    bubbleTitle: "Tomia · 待命",
    showBubble: false,
  };
}

export function defaultPetPosition(workArea: PetRect): { x: number; y: number } {
  return {
    x: Math.round(workArea.x + workArea.width - PET_WINDOW_WIDTH - 24),
    y: Math.round(workArea.y + workArea.height - PET_WINDOW_HEIGHT - 18),
  };
}

export function snapPetPosition(pos: { x: number; y: number }, workArea: PetRect): { x: number; y: number } {
  const minX = workArea.x + PET_EDGE_MARGIN;
  const maxX = workArea.x + workArea.width - PET_WINDOW_WIDTH - PET_EDGE_MARGIN;
  const minY = workArea.y + PET_EDGE_MARGIN;
  const maxY = workArea.y + workArea.height - PET_WINDOW_HEIGHT - PET_EDGE_MARGIN;
  let x = Math.min(maxX, Math.max(minX, Math.round(pos.x)));
  let y = Math.min(maxY, Math.max(minY, Math.round(pos.y)));
  if (x - minX <= PET_SNAP_THRESHOLD) x = minX;
  else if (maxX - x <= PET_SNAP_THRESHOLD) x = maxX;
  if (y - minY <= PET_SNAP_THRESHOLD) y = minY;
  else if (maxY - y <= PET_SNAP_THRESHOLD) y = maxY;
  return { x, y };
}

export function resolvePetPosition(pref: PetPref, areas: PetRect[], primaryArea: PetRect): { x: number; y: number } {
  if (typeof pref.x === "number" && typeof pref.y === "number") {
    const visible = areas.find((area) => {
      const ox = Math.min(pref.x! + PET_WINDOW_WIDTH, area.x + area.width) - Math.max(pref.x!, area.x);
      const oy = Math.min(pref.y! + PET_WINDOW_HEIGHT, area.y + area.height) - Math.max(pref.y!, area.y);
      return ox >= 48 && oy >= 48;
    });
    if (visible) return snapPetPosition({ x: pref.x, y: pref.y }, visible);
  }
  return defaultPetPosition(primaryArea);
}
