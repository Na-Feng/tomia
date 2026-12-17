import type { BoundWorkspace } from "../types.js";

export interface BreadcrumbSegment {
  label: string;
  path: string;
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function trimTrailingSlash(value: string): string {
  if (value === "/" || /^[A-Za-z]:\/?$/.test(value)) return value.endsWith("/") ? value : `${value}/`;
  return value.replace(/\/+$/, "");
}

export function pathBaseName(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return rawPath.trim();
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}\\`;
  return trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? trimmed;
}

export function inferHomePrefix(fullPath: string, home?: string): string | undefined {
  if (home) return trimTrailingSlash(normalizeSlashes(home));
  const norm = normalizeSlashes(fullPath);
  const unixMatch = /^(\/(?:Users|home)\/[^/]+)(?:\/|$)/.exec(norm);
  if (unixMatch) return unixMatch[1];
  const winMatch = /^([A-Za-z]:\/Users\/[^/]+)(?:\/|$)/i.exec(norm);
  if (winMatch) return winMatch[1];
  return undefined;
}

export function abbreviateHomePath(fullPath: string, home?: string): string {
  const norm = trimTrailingSlash(normalizeSlashes(fullPath));
  const prefix = inferHomePrefix(norm, home);
  if (!prefix) return norm;
  if (norm === prefix) return "~";
  if (norm.startsWith(`${prefix}/`)) return `~${norm.slice(prefix.length)}`;
  return norm;
}

export function formatParentLocation(fullPath: string, home?: string): string {
  const abbreviated = abbreviateHomePath(fullPath, home);
  if (abbreviated === "~" || abbreviated === "/") return abbreviated;
  const idx = abbreviated.lastIndexOf("/");
  if (idx <= 0) return idx === 0 ? "/" : "";
  return abbreviated.slice(0, idx);
}

export function buildBreadcrumbs(current: string, home?: string): BreadcrumbSegment[] {
  const norm = trimTrailingSlash(normalizeSlashes(current));
  if (!norm) return [];
  const prefix = inferHomePrefix(norm, home);
  if (prefix && (norm === prefix || norm.startsWith(`${prefix}/`))) {
    const rest = norm === prefix ? [] : norm.slice(prefix.length + 1).split("/").filter(Boolean);
    const segments: BreadcrumbSegment[] = [{ label: "~", path: prefix }];
    let acc = prefix;
    for (const part of rest) {
      acc = `${acc}/${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }
  const winRoot = /^([A-Za-z]:)\/?(.*)$/.exec(norm);
  if (winRoot) {
    const drive = `${winRoot[1]}/`;
    const parts = (winRoot[2] ?? "").split("/").filter(Boolean);
    const segments: BreadcrumbSegment[] = [{ label: winRoot[1]!, path: drive }];
    let acc = winRoot[1]!;
    for (const part of parts) {
      acc = `${acc}/${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }
  const parts = norm.split("/").filter(Boolean);
  const segments: BreadcrumbSegment[] = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of parts) {
    acc = `${acc}/${part}`;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

export function isDirectPathInput(raw: string): boolean {
  const text = raw.trim();
  if (!text) return false;
  return text === "~" || text.startsWith("~/") || text.startsWith("~\\") || text.startsWith("/") || text.startsWith("./") || text.startsWith("../") || /^[A-Za-z]:[\\/]/.test(text);
}

export function filterRecentWorkspaces(list: BoundWorkspace[], query: string): BoundWorkspace[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return list;
  return list.filter((ws) => ws.name.toLowerCase().includes(needle) || ws.path.toLowerCase().includes(needle));
}

export function filterDirectoryEntries<T extends { name: string }>(entries: T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle || isDirectPathInput(needle)) return entries;
  return entries.filter((entry) => entry.name.toLowerCase().includes(needle));
}

export function disambiguateWorkspaceLabels(paths: string[]): Record<string, string> {
  const bases = new Map<string, string[]>();
  for (const raw of paths) {
    const base = pathBaseName(raw);
    const list = bases.get(base) ?? [];
    list.push(raw);
    bases.set(base, list);
  }
  const labels: Record<string, string> = {};
  for (const raw of paths) {
    const base = pathBaseName(raw);
    const group = bases.get(base) ?? [];
    if (group.length <= 1) {
      labels[raw] = base;
      continue;
    }
    const parts = raw.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
    labels[raw] = parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : base;
  }
  return labels;
}
