import { formatTokenCount } from "./formatUtils.js";
import { formatUserMessageText } from "./messageUtils.js";

export const PASTE_COLLAPSE_MIN_LINES = 8;
export const PASTE_COLLAPSE_MIN_CHARS = 600;
export const MAX_PASTED_SNIPPETS = 8;

export interface PastedSnippet {
  id: string;
  label: string;
  text: string;
  lineCount: number;
  charCount: number;
  preview: string;
}

export function normalizeLineEndings(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function shouldCollapsePaste(raw: string): boolean {
  const text = normalizeLineEndings(raw);
  if (text.length >= PASTE_COLLAPSE_MIN_CHARS) return true;
  return text.split("\n").length >= PASTE_COLLAPSE_MIN_LINES;
}

export function inferPasteKindLabel(text: string): string {
  const trimmed = text.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    if (trimmed.includes('"')) return "JSON 片段";
  }
  if (/^(?:diff --git|@@ -\d|--- a\/|\+\+\+ b\/)/m.test(trimmed)) return "Diff 片段";
  if (/(?:Traceback \(most recent call last\)|Error:|Exception:|\bat\s+\S+:\d+:\d+)/m.test(trimmed)) return "日志 / 堆栈";
  if (/(?:^|\n)\s*(?:import\s|export\s|function\s|const\s|let\s|class\s|interface\s|type\s|def\s|func\s|fn\s|SELECT\s)/i.test(trimmed)) return "代码片段";
  return "粘贴内容";
}

export function formatSnippetMeta(lineCount: number, charCount: number): string {
  return `${lineCount} 行 · ${formatTokenCount(charCount)} 字`;
}

export function createPastedSnippet(raw: string, existingCount = 0): PastedSnippet {
  const text = normalizeLineEndings(raw);
  const lines = text.split("\n");
  const firstLine = lines.find((line) => line.trim().length > 0)?.trim() ?? "";
  const preview = firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
  const kind = inferPasteKindLabel(text);
  return {
    id: `paste-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    label: `${kind} #${existingCount + 1}`,
    text,
    lineCount: lines.length,
    charCount: text.length,
    preview,
  };
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function unescapeAttr(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

export function composeUserMessageWithPastes(text: string, files: string[], snippets: PastedSnippet[]): string {
  if (snippets.length === 0) return formatUserMessageText(text, files);
  const blocks = snippets.map((snippet) =>
    `<pasted-content label="${escapeAttr(snippet.label)}" lines="${snippet.lineCount}" chars="${snippet.charCount}">\n${snippet.text}\n</pasted-content>`,
  );
  const trimmed = text.trim();
  const body = trimmed ? `${trimmed}\n\n${blocks.join("\n\n")}` : blocks.join("\n\n");
  return formatUserMessageText(body, files);
}

const PASTED_BLOCK_RE = /<pasted-content\s+label="([^"]*)"\s+lines="(\d+)"\s+chars="(\d+)">\n([\s\S]*?)\n<\/pasted-content>/g;

export function parsePastedContentBlocks(body: string): { text: string; snippets: PastedSnippet[] } {
  if (!body.includes("<pasted-content ")) return { text: body, snippets: [] };
  const snippets: PastedSnippet[] = [];
  let index = 0;
  const remaining = body.replace(PASTED_BLOCK_RE, (_match, rawLabel: string, rawLines: string, rawChars: string, content: string) => {
    const label = unescapeAttr(rawLabel) || `粘贴内容 #${index + 1}`;
    const lineCount = Number(rawLines) || content.split("\n").length;
    const charCount = Number(rawChars) || content.length;
    const firstLine = content.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
    const preview = firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
    snippets.push({
      id: `parsed-paste-${index++}`,
      label,
      text: content,
      lineCount,
      charCount,
      preview,
    });
    return "";
  });
  return { text: remaining.replace(/\n{3,}/g, "\n\n").trim(), snippets };
}

export function stripPastedMarkersForPlainText(body: string): string {
  const { text, snippets } = parsePastedContentBlocks(body);
  if (snippets.length === 0) return body;
  const parts = [text, ...snippets.map((s) => s.text)].filter(Boolean);
  return parts.join("\n\n");
}
