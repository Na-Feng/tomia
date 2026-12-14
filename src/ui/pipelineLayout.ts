export const DAG_CARD_WIDTH = 224;
export const DAG_CARD_HEIGHT = 96;
export const DAG_COL_GAP = 48;
export const DAG_ROW_GAP = 16;
export const DAG_PAD = 16;

export interface DagLayoutItem {
  id: string;
  briefId?: string;
  depends_on: string[];
  priority?: number;
}

export interface DagNodeLayout {
  id: string;
  briefId: string;
  layer: number;
  row: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DagEdgeLayout {
  from: string;
  to: string;
  path: string;
}

export interface DagLayoutResult {
  layers: string[][];
  nodes: Record<string, DagNodeLayout>;
  edges: DagEdgeLayout[];
  width: number;
  height: number;
  cycleIds: string[];
  missingDeps: Array<{ taskId: string; missing: string }>;
}

export function computeDagLayout(items: DagLayoutItem[]): DagLayoutResult {
  const byId = new Map(items.map((item) => [item.id, item]));
  const byBriefId = new Map(items.map((item) => [item.briefId ?? item.id, item]));
  const ids = new Set(items.map((item) => item.id));
  const deps = new Map<string, string[]>();
  const missingDeps: Array<{ taskId: string; missing: string }> = [];
  for (const item of items) {
    const valid: string[] = [];
    for (const rawDep of item.depends_on) {
      const dep = byId.get(rawDep)?.id ?? byBriefId.get(rawDep)?.id;
      if (dep && ids.has(dep)) valid.push(dep);
      else missingDeps.push({ taskId: item.id, missing: rawDep });
    }
    deps.set(item.id, [...new Set(valid)]);
  }
  const dependents = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const item of items) {
    const list = deps.get(item.id) ?? [];
    indegree.set(item.id, list.length);
    for (const dep of list) dependents.set(dep, [...(dependents.get(dep) ?? []), item.id]);
  }
  const queue = items.filter((item) => (indegree.get(item.id) ?? 0) === 0).map((item) => item.id);
  const layerOf = new Map<string, number>();
  const processed = new Set<string>();
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index] ?? "";
    const layer = Math.max(0, ...(deps.get(id) ?? []).map((dep) => (layerOf.get(dep) ?? 0) + 1));
    layerOf.set(id, layer);
    processed.add(id);
    for (const next of dependents.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  const cycleIds = items.filter((item) => !processed.has(item.id)).map((item) => item.id);
  const maxAcyclicLayer = Math.max(-1, ...[...layerOf.values()]);
  const layers: string[][] = [];
  const nodes: Record<string, DagNodeLayout> = {};
  for (const item of items) {
    const layer = layerOf.get(item.id) ?? maxAcyclicLayer + 1;
    while (layers.length <= layer) layers.push([]);
    layers[layer]?.push(item.id);
  }
  for (const [layer, layerItems] of layers.entries()) {
    layerItems.sort((a, b) => {
      const left = byId.get(a);
      const right = byId.get(b);
      return ((left?.priority ?? 100) - (right?.priority ?? 100)) || (left?.briefId ?? a).localeCompare(right?.briefId ?? b);
    });
    layerItems.forEach((id, row) => {
      nodes[id] = {
        id, briefId: byId.get(id)?.briefId ?? id, layer, row,
        x: DAG_PAD + layer * (DAG_CARD_WIDTH + DAG_COL_GAP),
        y: DAG_PAD + row * (DAG_CARD_HEIGHT + DAG_ROW_GAP),
        width: DAG_CARD_WIDTH, height: DAG_CARD_HEIGHT,
      };
    });
  }
  const edges: DagEdgeLayout[] = [];
  for (const item of items) {
    for (const dep of deps.get(item.id) ?? []) {
      const from = nodes[dep];
      const to = nodes[item.id];
      if (!from || !to) continue;
      const x1 = from.x + from.width;
      const y1 = from.y + from.height / 2;
      const x2 = to.x;
      const y2 = to.y + to.height / 2;
      const bend = Math.max(32, Math.abs(x2 - x1) / 2);
      edges.push({ from: dep, to: item.id, path: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}` });
    }
  }
  const layerCount = Math.max(1, layers.length);
  const maxRows = Math.max(1, ...layers.map((layer) => layer.length));
  return {
    layers, nodes, edges, cycleIds, missingDeps,
    width: DAG_PAD * 2 + layerCount * DAG_CARD_WIDTH + Math.max(0, layerCount - 1) * DAG_COL_GAP,
    height: DAG_PAD * 2 + maxRows * DAG_CARD_HEIGHT + Math.max(0, maxRows - 1) * DAG_ROW_GAP,
  };
}

export function findScopeOverlapPairs(briefs: Array<{ id: string; scope: { paths: string[] } }>): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < briefs.length; i++) {
    for (let j = i + 1; j < briefs.length; j++) {
      const a = briefs[i];
      const b = briefs[j];
      if (!a || !b) continue;
      const overlaps = a.scope.paths.some((left) => b.scope.paths.some((right) => scopePatternsOverlap(left, right)));
      if (overlaps) pairs.push([a.id, b.id]);
    }
  }
  return pairs.sort(([a1, b1], [a2, b2]) => a1.localeCompare(a2) || b1.localeCompare(b2));
}

function normalizeScopePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/").replace(/\/+$/, "") || ".";
}

function segmentsOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0) return b.every((part) => part === "**");
  if (b.length === 0) return a.every((part) => part === "**");
  if (a[0] === "**") return segmentsOverlap(a.slice(1), b) || segmentsOverlap(a, b.slice(1));
  if (b[0] === "**") return segmentsOverlap(a, b.slice(1)) || segmentsOverlap(a.slice(1), b);
  return segmentPatternsOverlap(a[0] ?? "", b[0] ?? "") && segmentsOverlap(a.slice(1), b.slice(1));
}

function compileSegment(pattern: string): Array<{ star: boolean; char?: string }> {
  const tokens: Array<{ star: boolean; char?: string }> = [];
  for (const char of pattern) tokens.push(char === "*" ? { star: true } : { star: false, char });
  return tokens;
}

function skipStars(tokens: Array<{ star: boolean; char?: string }>, position: number, output = new Set<number>()): Set<number> {
  if (output.has(position)) return output;
  output.add(position);
  if (tokens[position]?.star) skipStars(tokens, position + 1, output);
  return output;
}

function segmentPatternsOverlap(left: string, right: string): boolean {
  if (left === right) return true;
  if (!left.includes("*") && !right.includes("*")) return false;
  const a = compileSegment(left);
  const b = compileSegment(right);
  const start = new Set<string>();
  for (const pa of skipStars(a, 0)) for (const pb of skipStars(b, 0)) start.add(`${pa}:${pb}`);
  const queue = [...start];
  const seen = new Set<string>();
  for (let index = 0; index < queue.length; index++) {
    const key = queue[index] ?? "";
    if (seen.has(key)) continue;
    seen.add(key);
    const [pa = 0, pb = 0] = key.split(":").map(Number);
    if (pa === a.length && pb === b.length) return true;
    const transitionsA = pa < a.length ? [a[pa]].filter(Boolean) : [];
    const transitionsB = pb < b.length ? [b[pb]].filter(Boolean) : [];
    for (const ta of transitionsA) {
      for (const tb of transitionsB) {
        if (!ta || !tb) continue;
        if (!ta.star && !tb.star && ta.char !== tb.char) continue;
        const nextA = ta.star ? pa : pa + 1;
        const nextB = tb.star ? pb : pb + 1;
        for (const ca of skipStars(a, nextA)) {
          for (const cb of skipStars(b, nextB)) {
            const nextKey = `${ca}:${cb}`;
            if (!seen.has(nextKey)) queue.push(nextKey);
          }
        }
      }
    }
  }
  return false;
}

function scopedGlob(pattern: string): string[] {
  return pattern === "." ? [pattern, "**"] : pattern.endsWith("/**") ? [pattern] : [pattern, `${pattern}/**`];
}

function scopePatternsOverlap(rawLeft: string, rawRight: string): boolean {
  const left = normalizeScopePath(rawLeft);
  const right = normalizeScopePath(rawRight);
  if (left === right) return true;
  for (const a of scopedGlob(left)) {
    for (const b of scopedGlob(right)) {
      if (segmentsOverlap(a.split("/"), b.split("/"))) return true;
    }
  }
  return false;
}
