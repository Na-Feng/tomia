import type { AssistantRecord } from "../types.js";

export type AssistantListItem = AssistantRecord & { invalid?: string };
export type AssistantStatusFilter = "all" | "enabled" | "disabled" | "invalid";

export interface AssistantStatusCounts {
  all: number;
  enabled: number;
  disabled: number;
  invalid: number;
}

export function assistantStatusKey(item: Pick<AssistantListItem, "enabled" | "invalid">): Exclude<AssistantStatusFilter, "all"> {
  if (item.invalid) return "invalid";
  return item.enabled ? "enabled" : "disabled";
}

export function countAssistantsByStatus(items: readonly AssistantListItem[]): AssistantStatusCounts {
  const counts: AssistantStatusCounts = { all: items.length, enabled: 0, disabled: 0, invalid: 0 };
  for (const item of items) counts[assistantStatusKey(item)] += 1;
  return counts;
}

function matchesQuery(item: AssistantListItem, query: string): boolean {
  if (!query) return true;
  const haystacks = [item.name, item.description ?? "", item.profile.model ?? "", item.profile.engine, item.profile.provider_id ?? ""];
  return haystacks.some((value) => value.toLowerCase().includes(query));
}

const STATUS_ORDER: Record<Exclude<AssistantStatusFilter, "all">, number> = {
  invalid: 0,
  enabled: 1,
  disabled: 2,
};

export function filterAndSortAssistants(
  items: readonly AssistantListItem[],
  rawQuery: string,
  filter: AssistantStatusFilter = "all",
): AssistantListItem[] {
  const query = rawQuery.trim().toLowerCase();
  return items
    .filter((item) => (filter === "all" || assistantStatusKey(item) === filter) && matchesQuery(item, query))
    .sort((a, b) => STATUS_ORDER[assistantStatusKey(a)] - STATUS_ORDER[assistantStatusKey(b)] || a.name.localeCompare(b.name, "zh-CN"));
}

export function filterComposerAssistants(items: readonly AssistantListItem[], rawQuery: string): AssistantListItem[] {
  const query = rawQuery.trim().toLowerCase();
  return items
    .filter((item) => item.enabled && matchesQuery(item, query))
    .sort((a, b) => Number(Boolean(a.invalid)) - Number(Boolean(b.invalid)) || a.name.localeCompare(b.name, "zh-CN"));
}
