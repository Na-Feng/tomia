import type { ThreadItemRecord } from "../types.js";
import { extractMarkdownHeadings } from "./markdown.js";
import { parseUserMessageText } from "./messageUtils.js";

export interface OutlineHeading {
  level: 1 | 2 | 3;
  title: string;
  anchorId: string;
}

export interface TurnSection {
  index: number;
  seq: number;
  anchorId: string;
  title: string;
  userItem: ThreadItemRecord;
  bodyItems: ThreadItemRecord[];
  headings: OutlineHeading[];
  toolCount: number;
  hasPendingApproval: boolean;
  pendingApprovalId?: string;
  pendingApprovalKind?: "permission" | "question" | "escalation";
  hasError: boolean;
}

export interface ConversationStructure {
  leading: ThreadItemRecord[];
  turns: TurnSection[];
}

const headingCache = new Map<string, { text: string; headings: OutlineHeading[] }>();

function extractCachedHeadings(threadId: string, seq: number, text: string): OutlineHeading[] {
  const key = `${threadId}:${seq}:${text.length}`;
  const cached = headingCache.get(key);
  if (cached && cached.text === text) return cached.headings;
  const headings = extractMarkdownHeadings(text, `turn-${seq}`).map((h) => ({
    level: h.level,
    title: h.text,
    anchorId: h.anchorId,
  }));
  if (headingCache.size >= 2000) headingCache.delete(headingCache.keys().next().value!);
  headingCache.set(key, { text, headings });
  return headings;
}

export function buildConversationTurns(items: ThreadItemRecord[]): ConversationStructure {
  const leading: ThreadItemRecord[] = [];
  const turns: TurnSection[] = [];
  let current: TurnSection | undefined;

  for (const item of items) {
    if (item.kind === "user") {
      const index = turns.length + 1;
      const text = String(item.data.text ?? "");
      const images = Array.isArray(item.data.images) ? item.data.images : [];
      const { files, body } = parseUserMessageText(text);
      const firstLine = body.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
      const fileTitle = files.join(" ");
      const title = (firstLine || fileTitle).slice(0, 36) || (images.length > 0 ? `图片提问 (${images.length})` : `第 ${index} 轮`);
      current = {
        index,
        seq: item.seq,
        anchorId: `turn-section-${item.seq}`,
        title,
        userItem: item,
        bodyItems: [],
        headings: [],
        toolCount: 0,
        hasPendingApproval: false,
        hasError: false,
      };
      turns.push(current);
      continue;
    }

    if (!current) {
      leading.push(item);
      continue;
    }

    if (item.data.actor && (item.kind === "tool" || item.kind === "thinking")) continue;
    current.bodyItems.push(item);
    if (item.kind === "tool") current.toolCount++;
    if (item.kind === "approval" && item.data.state === "PENDING") {
      current.hasPendingApproval = true;
      if (!current.pendingApprovalId) {
        current.pendingApprovalId = String(item.data.approval_id ?? "");
        current.pendingApprovalKind = item.data.kind as TurnSection["pendingApprovalKind"];
      }
    }
    if (item.kind === "notice" && (item.data.kind === "error" || item.data.kind === "conflict")) current.hasError = true;
    if (item.kind === "assistant") {
      if (item.data.collab) {
        const cardKind = String(item.data.card_kind ?? "");
        const role = String(item.data.role ?? "");
        const taskId = String(item.data.task_id ?? "");
        const reviewRound = Number(item.data.review_round ?? 1);
        const deliveryRound = Number(item.data.delivery_round ?? 1);
        const title = cardKind === "plan"
          ? "落地方案与任务清单"
          : cardKind === "review"
            ? `${taskId} 审查（第 ${reviewRound} 轮）`
            : cardKind === "delivery"
              ? `终审验收（第 ${deliveryRound} 轮）`
              : role === "executor"
                ? `${taskId} 执行`
                : "";
        if (title) current.headings.push({ level: 2, title, anchorId: `collab-item-${item.seq}` });
      }
      current.headings.push(...extractCachedHeadings(item.thread_id, item.seq, String(item.data.text ?? "")));
    }
  }

  return { leading, turns };
}

export function filterOutlineTurns(turns: TurnSection[], query: string): TurnSection[] {
  const q = query.trim().toLowerCase();
  if (!q) return turns;
  const out: TurnSection[] = [];
  for (const turn of turns) {
    if (turn.title.toLowerCase().includes(q)) {
      out.push(turn);
      continue;
    }
    const headings = turn.headings.filter((heading) => heading.title.toLowerCase().includes(q));
    if (headings.length > 0) out.push({ ...turn, headings });
  }
  return out;
}

export function shouldShowOutline(turns: TurnSection[]): boolean {
  return turns.length >= 2 || turns.reduce((sum, turn) => sum + turn.headings.length, 0) >= 2;
}

export interface OutlineTick {
  key: string;
  kind: "turn" | "heading";
  turnSeq: number;
  anchorId: string;
  active: boolean;
  pending: boolean;
}

export function buildOutlineTicks(
  turns: TurnSection[],
  activeTurnSeq?: number,
  activeAnchorId?: string,
  maxTicks = 28,
): OutlineTick[] {
  const totalEntries = turns.length + turns.reduce((sum, turn) => sum + turn.headings.length, 0);
  if (totalEntries <= 24) {
    const ticks: OutlineTick[] = [];
    for (const turn of turns) {
      ticks.push({ key: `turn-${turn.seq}`, kind: "turn", turnSeq: turn.seq, anchorId: turn.anchorId, active: activeTurnSeq === turn.seq, pending: turn.hasPendingApproval });
      for (const heading of turn.headings) {
        ticks.push({ key: `heading-${heading.anchorId}`, kind: "heading", turnSeq: turn.seq, anchorId: heading.anchorId, active: activeAnchorId === heading.anchorId, pending: false });
      }
    }
    return ticks;
  }
  if (turns.length <= maxTicks) {
    return turns.map((turn) => ({ key: `turn-${turn.seq}`, kind: "turn", turnSeq: turn.seq, anchorId: turn.anchorId, active: activeTurnSeq === turn.seq, pending: turn.hasPendingApproval }));
  }
  const ticks: OutlineTick[] = [];
  for (let b = 0; b < maxTicks; b++) {
    const start = Math.floor((b * turns.length) / maxTicks);
    const end = Math.floor(((b + 1) * turns.length) / maxTicks);
    const slice = turns.slice(start, end);
    if (slice.length === 0) continue;
    const pendingTurn = slice.find((t) => t.hasPendingApproval);
    const activeTurn = slice.find((t) => t.seq === activeTurnSeq);
    const rep = pendingTurn ?? activeTurn ?? slice[0]!;
    ticks.push({ key: `bucket-${b}-${rep.seq}`, kind: "turn", turnSeq: rep.seq, anchorId: rep.anchorId, active: Boolean(activeTurn), pending: Boolean(pendingTurn) });
  }
  return ticks;
}
