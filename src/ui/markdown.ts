import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

export interface MarkdownListItem {
  text: string;
  checked?: boolean;
  blocks?: MarkdownBlock[];
  children?: Array<{ kind: "ul" | "ol"; items: MarkdownListItem[] }>;
}

export type CalloutVariant = "note" | "tip" | "important" | "warning" | "caution";
export type TableAlign = "left" | "center" | "right";

export type MarkdownBlock =
  | { kind: "code"; lang: string; meta?: string; filename?: string; code: string; streaming?: boolean }
  | { kind: "callout"; variant: CalloutVariant; lines: string[]; blocks?: MarkdownBlock[] }
  | { kind: "image"; alt: string; src: string }
  | { kind: "image_loading"; alt: string }
  | { kind: "math"; tex: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "hr" }
  | { kind: "ul"; items: MarkdownListItem[] }
  | { kind: "ol"; items: MarkdownListItem[] }
  | { kind: "quote"; lines: string[]; blocks?: MarkdownBlock[] }
  | { kind: "table"; headers: string[]; rows: string[][]; aligns?: TableAlign[] }
  | { kind: "paragraph"; text: string };

export interface MarkdownHeading {
  level: 1 | 2 | 3;
  text: string;
  anchorId: string;
}

export interface StreamingMarkdownSplit {
  frozen: string[];
  active: string;
}

interface MdastPos {
  start?: { offset?: number };
  end?: { offset?: number };
}

interface MdastNode {
  type: string;
  value?: string;
  lang?: string | null;
  meta?: string | null;
  depth?: number;
  ordered?: boolean | null;
  checked?: boolean | null;
  align?: Array<string | null> | null;
  alt?: string | null;
  url?: string;
  children?: MdastNode[];
  position?: MdastPos;
}

const markdownProcessor = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
const IMAGE_LOADING_SENTINEL = /^<!--tomia:image-loading:([A-Za-z0-9%._~-]*)-->$/;
const CALLOUT_HEADER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n([\s\S]*))?$/i;
const MERMAID_HEADER_RE = /^(?:(?:flowchart|graph)\s+(?:TB|TD|BT|RL|LR)\b|sequenceDiagram\b|classDiagram(?:-v2)?\b|stateDiagram(?:-v2)?\b|erDiagram\b|gantt\b|pie(?:\s+showData|\s+title\b|\s*$)|mindmap\b|timeline\b|gitGraph\b|journey\b|quadrantChart\b|xychart-beta\b|sankey-beta\b|block-beta\b|architecture-beta\b|C4(?:Context|Container|Component|Dynamic|Deployment)\b|requirementDiagram\b)/i;
const MATH_CODE_LANGS = new Set(["math", "latex", "tex", "katex"]);

function normalizeLineEndings(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

function parseFenceOpener(line: string): { char: "`" | "~"; len: number } | null {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
  if (!m) return null;
  const seq = m[1]!;
  const char = seq[0] as "`" | "~";
  if (char === "`" && line.slice(m[0].length).includes("`")) return null;
  return { char, len: seq.length };
}

function isFenceCloser(line: string, char: "`" | "~", minLen: number): boolean {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return Boolean(m && m[1]![0] === char && m[1]!.length >= minLen);
}

function preprocessStreamingImages(raw: string): string {
  if (!raw.includes("data:image/")) return raw;
  const lines = raw.split("\n");
  const out: string[] = [];
  let fence: { char: "`" | "~"; len: number } | null = null;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (fence) {
      out.push(line);
      if (isFenceCloser(line, fence.char, fence.len)) fence = null;
      i++;
      continue;
    }
    const opener = parseFenceOpener(line);
    if (opener) {
      fence = opener;
      out.push(line);
      i++;
      continue;
    }
    const loadingMd = /!\[([^\]]*)\]\(data:image\/[^)\s]*$/i.exec(line);
    const bareData = /^[ \t]*data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]{32,}$/i.test(line);
    if (loadingMd || bareData) {
      const alt = encodeURIComponent(loadingMd?.[1] ?? "");
      out.push(`<!--tomia:image-loading:${alt}-->`);
      i++;
      while (i < lines.length && /^[ \t]*[A-Za-z0-9+/=]{32,}[)\s]*$/.test(lines[i] ?? "")) i++;
      continue;
    }
    out.push(line);
    i++;
  }
  return out.join("\n");
}

function replaceLatexOutsideInlineCode(chunk: string): string {
  if (!chunk.includes("\\[") && !chunk.includes("\\(")) return chunk;
  let out = "";
  let i = 0;
  while (i < chunk.length) {
    if (chunk[i] === "`") {
      let ticks = 1;
      while (chunk[i + ticks] === "`") ticks++;
      const marker = "`".repeat(ticks);
      const close = chunk.indexOf(marker, i + ticks);
      if (close !== -1) {
        out += chunk.slice(i, close + ticks);
        i = close + ticks;
        continue;
      }
      out += chunk.slice(i);
      break;
    }
    if (chunk[i] === "\\" && (i === 0 || chunk[i - 1] !== "\\")) {
      if (chunk[i + 1] === "[") {
        const close = chunk.indexOf("\\]", i + 2);
        if (close !== -1) {
          const body = chunk.slice(i + 2, close).trim();
          if (body) {
            const needBefore = out.length > 0 && !out.endsWith("\n");
            const after = chunk[close + 2];
            const needAfter = after !== undefined && after !== "\n";
            out += `${needBefore ? "\n" : ""}$$\n${body}\n$$${needAfter ? "\n" : ""}`;
            i = close + 2;
            continue;
          }
        }
      }
      if (chunk[i + 1] === "(") {
        const close = chunk.indexOf("\\)", i + 2);
        if (close !== -1) {
          const inner = chunk.slice(i + 2, close);
          if (!inner.includes("\n") && inner.trim()) {
            out += `$${inner.trim()}$`;
            i = close + 2;
            continue;
          }
        }
      }
    }
    out += chunk[i];
    i++;
  }
  return out;
}

export function normalizeLatexDelimiters(raw: string): string {
  if (!raw.includes("\\[") && !raw.includes("\\(")) return raw;
  const lines = raw.split("\n");
  const out: string[] = [];
  let proseBuf: string[] = [];
  let fence: { char: "`" | "~"; len: number } | null = null;
  const flushProse = () => {
    if (proseBuf.length === 0) return;
    out.push(replaceLatexOutsideInlineCode(proseBuf.join("\n")));
    proseBuf = [];
  };
  for (const line of lines) {
    if (fence) {
      out.push(line);
      if (isFenceCloser(line, fence.char, fence.len)) fence = null;
      continue;
    }
    const opener = parseFenceOpener(line);
    if (opener) {
      flushProse();
      fence = opener;
      out.push(line);
      continue;
    }
    proseBuf.push(line);
  }
  flushProse();
  return out.join("\n");
}

export function parseCodeFenceMeta(rawLang: string | null | undefined, rawMeta: string | null | undefined): { lang: string; filename?: string } {
  let lang = (rawLang ?? "").trim();
  const meta = (rawMeta ?? "").trim();
  let filename: string | undefined;
  const colonIdx = lang.indexOf(":");
  if (colonIdx > 0) {
    const candidate = lang.slice(colonIdx + 1).trim();
    lang = lang.slice(0, colonIdx).trim();
    if (candidate) filename = candidate;
  }
  if (!filename && meta) {
    const kv = /(?:^|\s)(?:title|file|filename|path)=["']?([^\s"']+)["']?/i.exec(meta);
    if (kv?.[1]) {
      filename = kv[1];
    } else {
      const first = meta.split(/\s+/)[0] ?? "";
      if (/^[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z0-9]+(?::\d+(?:-\d+)?)?$/.test(first)) {
        filename = first;
      }
    }
  }
  return { lang, ...(filename ? { filename } : {}) };
}

export function looksLikeMermaid(code: string): boolean {
  let text = code.trim();
  if (!text) return false;
  if (text.startsWith("---\n")) {
    const end = text.indexOf("\n---", 4);
    if (end !== -1) text = text.slice(end + 4).trim();
  }
  const firstLine = text.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("%%")) ?? "";
  return MERMAID_HEADER_RE.test(firstLine);
}

export function isMermaidErrorSvg(svg: string): boolean {
  if (!svg || !svg.includes("<svg")) return true;
  const body = svg.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  return /aria-roledescription=["']error["']/i.test(body)
    || /\bclass=["'][^"']*\berror-text\b[^"']*["']/i.test(body)
    || body.includes("Syntax error in text");
}

export function isAsciiDiagram(code: string): boolean {
  const lines = code.split("\n");
  if (lines.length < 2) return false;
  if (/[┌┐└┘├┤┬┴┼─│═║╔╗╚╝╠╣╦╩╬▼▲◄►]/.test(code)) return true;
  const arrowLines = lines.filter((l) => /(?:-->|<--|->|<-|\+-+\+|^\s*[|+v^]\s*$)/.test(l)).length;
  return arrowLines >= 2;
}

function sliceNode(node: MdastNode, src: string): string {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start === "number" && typeof end === "number" && end >= start) {
    return src.slice(start, end);
  }
  return node.value ?? "";
}

function sliceChildren(node: MdastNode, src: string): string {
  const children = node.children;
  if (!children || children.length === 0) return "";
  const start = children[0]?.position?.start?.offset;
  const end = children[children.length - 1]?.position?.end?.offset;
  if (typeof start === "number" && typeof end === "number" && end >= start) {
    return src.slice(start, end);
  }
  return children.map((child) => sliceNode(child, src)).join("");
}

function isUnclosedFenceCode(node: MdastNode, src: string): boolean {
  const raw = sliceNode(node, src);
  const lines = raw.split("\n");
  const opener = parseFenceOpener(lines[0] ?? "");
  if (!opener) return false;
  if (lines.length < 2) return true;
  const closing = (lines[lines.length - 1] ?? "").replace(/^[ \t]{0,3}(?:>[ \t]?)+/, "");
  return !isFenceCloser(closing, opener.char, opener.len);
}

function cleanBlockquoteText(text: string): string {
  return text.split("\n").map((line, index) => index > 0 ? line.replace(/^[ \t]*>[ \t]?/, "") : line).join("\n");
}

function convertListItems(nodes: MdastNode[], src: string): MarkdownListItem[] {
  return nodes.map((li) => {
    const children = li.children ?? [];
    let checked = typeof li.checked === "boolean" ? li.checked : undefined;
    let text = "";
    const extraBlocks: MarkdownBlock[] = [];
    const subLists: Array<{ kind: "ul" | "ol"; items: MarkdownListItem[] }> = [];
    for (const child of children) {
      if (child.type === "paragraph" && !text && extraBlocks.length === 0 && subLists.length === 0) {
        text = sliceChildren(child, src).trim();
      } else if (child.type === "list") {
        subLists.push({
          kind: child.ordered ? "ol" : "ul",
          items: convertListItems(child.children ?? [], src),
        });
      } else {
        extraBlocks.push(...convertNode(child, src));
      }
    }
    if (checked === undefined) {
      const task = /^\[([ xX])\]\s*$/.exec(text);
      if (task) {
        checked = (task[1] ?? "").toLowerCase() === "x";
        text = "";
      }
    }
    return {
      text,
      ...(checked !== undefined ? { checked } : {}),
      ...(extraBlocks.length > 0 ? { blocks: extraBlocks } : {}),
      ...(subLists.length > 0 ? { children: subLists } : {}),
    };
  });
}

function convertBlockquote(node: MdastNode, src: string): MarkdownBlock {
  const children = node.children ?? [];
  const first = children[0];
  let variant: CalloutVariant | null = null;
  const blocks: MarkdownBlock[] = [];

  if (first?.type === "paragraph") {
    const firstText = cleanBlockquoteText(sliceChildren(first, src)).trim();
    const match = CALLOUT_HEADER_RE.exec(firstText);
    if (match) {
      variant = (match[1] ?? "note").toLowerCase() as CalloutVariant;
      const rest = (match[2] ?? "").trim();
      if (rest) blocks.push({ kind: "paragraph", text: rest });
      for (const child of children.slice(1)) blocks.push(...convertNode(child, src).map((block) => block.kind === "paragraph" ? { ...block, text: cleanBlockquoteText(block.text) } : block));
    }
  }
  if (!variant) {
    for (const child of children) blocks.push(...convertNode(child, src).map((block) => block.kind === "paragraph" ? { ...block, text: cleanBlockquoteText(block.text) } : block));
  }

  const lines: string[] = [];
  for (const block of blocks) {
    if (block.kind === "paragraph") lines.push(...block.text.split("\n"));
  }
  const hasRichChild = blocks.some((b) => b.kind !== "paragraph");
  if (variant) {
    return { kind: "callout", variant, lines, ...(hasRichChild ? { blocks } : {}) };
  }
  return { kind: "quote", lines, ...(hasRichChild ? { blocks } : {}) };
}

function convertTable(node: MdastNode, src: string): MarkdownBlock {
  const rowsNodes = node.children ?? [];
  const aligns: TableAlign[] = (node.align ?? []).map((a) => (a === "center" || a === "right" ? a : "left"));
  const extractRow = (rowNode: MdastNode | undefined): string[] =>
    (rowNode?.children ?? []).map((cell) => sliceChildren(cell, src).replace(/\\\|/g, "|").trim());
  const headers = extractRow(rowsNodes[0]);
  const rows = rowsNodes.slice(1).map((row) => extractRow(row));
  return { kind: "table", headers, rows, ...(aligns.length > 0 ? { aligns } : {}) };
}

function convertNode(node: MdastNode, src: string): MarkdownBlock[] {
  switch (node.type) {
    case "heading": {
      const level = Math.min(6, Math.max(1, node.depth ?? 1));
      return [{ kind: "heading", level, text: sliceChildren(node, src).trim() }];
    }
    case "thematicBreak":
      return [{ kind: "hr" }];
    case "code": {
      const code = node.value ?? "";
      const streaming = isUnclosedFenceCode(node, src);
      const parsed = parseCodeFenceMeta(node.lang, node.meta);
      let lang = parsed.lang;
      const lower = lang.toLowerCase();
      if (MATH_CODE_LANGS.has(lower) && !streaming && code.trim()) {
        return [{ kind: "math", tex: code.trim() }];
      }
      if (lower === "mmd") {
        lang = "mermaid";
      } else if ((!lower || lower === "text" || lower === "txt" || lower === "plaintext") && !streaming && looksLikeMermaid(code)) {
        lang = "mermaid";
      }
      return [{
        kind: "code",
        lang,
        ...(node.meta ? { meta: node.meta } : {}),
        ...(parsed.filename ? { filename: parsed.filename } : {}),
        code,
        ...(streaming ? { streaming: true } : {}),
      }];
    }
    case "math":
      return [{ kind: "math", tex: (node.value ?? "").trim() }];
    case "list":
      return [{ kind: node.ordered ? "ol" : "ul", items: convertListItems(node.children ?? [], src) }];
    case "blockquote":
      return [convertBlockquote(node, src)];
    case "table":
      return [convertTable(node, src)];
    case "html": {
      const raw = (node.value ?? "").trim();
      const sentinel = IMAGE_LOADING_SENTINEL.exec(raw);
      if (sentinel) {
        let alt = "";
        try { alt = decodeURIComponent(sentinel[1] ?? ""); } catch { alt = sentinel[1] ?? ""; }
        return [{ kind: "image_loading", alt }];
      }
      if (/^<!--[\s\S]*-->$/.test(raw)) return [];
      return raw ? [{ kind: "paragraph", text: raw }] : [];
    }
    case "paragraph": {
      const children = node.children ?? [];
      if (children.length === 1 && children[0]?.type === "image") {
        return [{ kind: "image", alt: children[0].alt ?? "", src: children[0].url ?? "" }];
      }
      if (children.length === 1 && children[0]?.type === "inlineMath") {
        const raw = sliceNode(children[0], src).trim();
        if (raw.startsWith("$$") && raw.endsWith("$$")) {
          return [{ kind: "math", tex: (children[0].value ?? "").trim() }];
        }
      }
      const text = sliceChildren(node, src);
      return text.trim() ? [{ kind: "paragraph", text }] : [];
    }
    default: {
      const fallback = sliceNode(node, src).trim();
      return fallback ? [{ kind: "paragraph", text: fallback }] : [];
    }
  }
}


function splitTableRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|")) text = text.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && text[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (text[i] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += text[i];
    }
  }
  cells.push(cell.trim());
  return cells;
}

function isTableDividerLine(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function parsePartialStreamingTable(src: string): MarkdownBlock | null {
  const lines = src.split("\n");
  if (lines.length !== 2) return null;
  const header = lines[0] ?? "";
  const divider = lines[1] ?? "";
  if (!header.trim().startsWith("|") || !header.includes("|") || !divider.trim().startsWith("|")) return null;
  if (!/^\|[\s:|-]*$/.test(divider.trim()) || !divider.includes("-")) return null;
  const headers = splitTableRow(header);
  return headers.length >= 2 ? { kind: "table", headers, rows: [] } : null;
}

function extractLargeTables(src: string): { text: string; tables: Map<string, MarkdownBlock> } {
  if (!src.includes("|")) return { text: src, tables: new Map() };
  const lines = src.split("\n");
  const out: string[] = [];
  const tables = new Map<string, MarkdownBlock>();
  let fence: { char: "`" | "~"; len: number } | null = null;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (fence) {
      out.push(line);
      if (isFenceCloser(line, fence.char, fence.len)) fence = null;
      i++;
      continue;
    }
    const opener = parseFenceOpener(line);
    if (opener) {
      fence = opener;
      out.push(line);
      i++;
      continue;
    }
    if (line.startsWith("|") && i + 2 < lines.length && isTableDividerLine(lines[i + 1] ?? "")) {
      let end = i + 2;
      while (end < lines.length && (lines[end] ?? "").startsWith("|")) end++;
      if (end - i - 2 >= 8) {
        const headers = splitTableRow(line);
        const aligns = splitTableRow(lines[i + 1] ?? "").map((cell) => cell.startsWith(":") && cell.endsWith(":") ? "center" as const : cell.endsWith(":") ? "right" as const : "left" as const);
        const rows = lines.slice(i + 2, end).map(splitTableRow);
        const key = `tomia-table-placeholder-${tables.size}`;
        tables.set(key, { kind: "table", headers, rows, ...(aligns.length ? { aligns } : {}) });
        if (out.length && out[out.length - 1]?.trim()) out.push("");
        out.push(key, "");
        i = end;
        continue;
      }
    }
    out.push(line);
    i++;
  }
  return { text: out.join("\n"), tables };
}

export function parseMarkdownBlocks(raw: string): MarkdownBlock[] {
  const normalized = normalizeLineEndings(raw);
  if (!normalized.trim()) return [];
  const preImage = preprocessStreamingImages(normalized);
  const directLoading = IMAGE_LOADING_SENTINEL.exec(preImage.trim());
  if (directLoading) {
    let alt = "";
    try { alt = decodeURIComponent(directLoading[1] ?? ""); } catch { alt = directLoading[1] ?? ""; }
    return [{ kind: "image_loading", alt }];
  }
  const prepared = normalizeLatexDelimiters(preImage);
  const partialTable = parsePartialStreamingTable(prepared.trim());
  if (partialTable) return [partialTable];
  const extracted = extractLargeTables(prepared);
  const tree = markdownProcessor.parse(extracted.text) as unknown as MdastNode;
  const blocks: MarkdownBlock[] = [];
  for (const child of tree.children ?? []) {
    for (const block of convertNode(child, extracted.text)) {
      const table = block.kind === "paragraph" ? extracted.tables.get(block.text.trim()) : undefined;
      blocks.push(table ?? block);
    }
  }
  return blocks;
}

export function splitStreamingMarkdown(raw: string): StreamingMarkdownSplit {
  const lines = normalizeLineEndings(raw).split("\n");
  const frozen: string[] = [];
  let buf: string[] = [];
  let fence: { char: "`" | "~"; len: number } | null = null;
  let inMath = false;
  let inBracketMath = false;
  const flushFrozen = () => {
    if (buf.length > 0) {
      frozen.push(buf.join("\n"));
      buf = [];
    }
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const isTail = index === lines.length - 1;
    if (fence) {
      buf.push(line);
      if (isFenceCloser(line, fence.char, fence.len)) {
        fence = null;
        flushFrozen();
      }
    } else if (inMath) {
      buf.push(line);
      if (/^[ \t]*\$\$[ \t]*$/.test(line)) {
        inMath = false;
        flushFrozen();
      }
    } else if (inBracketMath) {
      buf.push(line);
      if (/^[ \t]*\\\][ \t]*$/.test(line)) {
        inBracketMath = false;
        flushFrozen();
      }
    } else {
      const opener = parseFenceOpener(line);
      if (opener) {
        flushFrozen();
        fence = opener;
        buf.push(line);
      } else if (/^[ \t]*\$\$[ \t]*$/.test(line)) {
        flushFrozen();
        inMath = true;
        buf.push(line);
      } else if (/^[ \t]*\\\[[ \t]*$/.test(line)) {
        flushFrozen();
        inBracketMath = true;
        buf.push(line);
      } else if (!line.trim()) {
        if (!isTail) flushFrozen();
      } else {
        buf.push(line);
      }
    }
  }
  return { frozen, active: buf.join("\n") };
}

export function countIndexedHeadings(blocks: MarkdownBlock[]): number {
  return blocks.filter((block) => block.kind === "heading" && block.level <= 3).length;
}

export const IMAGE_FILE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg"]);

const COMMON_FILE_EXTENSIONS = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "md", "css", "scss", "html", "yaml", "yml", "toml", "sh", "py", "go", "rs", "sql", "txt", "env", "lock", "php", "rb", "java", "kt", "swift", "c", "cpp", "h", "hpp", "cs", "vue", "svelte", "graphql", "prisma", "png", "jpg", "jpeg", "webp", "gif", "svg"]);

export function parseWorkspaceFileRef(raw: string): { path: string; line?: number; endLine?: number } | null {
  const trimmed = raw.trim().replace(/^[([{<'"`]+/, "").replace(/[)\]}>.,;!?’”'"`]+$/, "");
  if (!trimmed || trimmed.includes("://") || trimmed.startsWith("/") || trimmed.split("/").includes("..")) return null;
  const match = /^([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z0-9]+)(?::(\d+)(?:-(\d+))?)?$/.exec(trimmed);
  if (!match) return null;
  const path = match[1] ?? "";
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  if (!path.includes("/") && !COMMON_FILE_EXTENSIONS.has(extension)) return null;
  const line = match[2] ? Number(match[2]) : undefined;
  const endLine = match[3] ? Number(match[3]) : undefined;
  return { path, ...(line ? { line } : {}), ...(endLine ? { endLine } : {}) };
}

export function extractMarkdownHeadings(raw: string, anchorPrefix: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  for (const block of parseMarkdownBlocks(raw)) {
    if (block.kind !== "heading" || block.level > 3) continue;
    headings.push({
      level: block.level as 1 | 2 | 3,
      text: block.text,
      anchorId: `${anchorPrefix}-h-${headings.length}`,
    });
  }
  return headings;
}

export function isPreviewableImagePath(path: string): boolean {
  const clean = path.trim();
  if (!clean || clean.startsWith("/") || clean.includes("://") || /^[A-Za-z]:/.test(clean) || clean.split(/[\\/]/).includes("..")) return false;
  return IMAGE_FILE_EXTENSIONS.has(clean.split(".").at(-1)?.toLowerCase() ?? "");
}

export function sanitizeMarkdownImageSrc(src: string, threadId?: string | null): { kind: "local"; url: string } | { kind: "data"; url: string } | { kind: "external"; url: string } | null {
  const clean = src.trim();
  if (!clean || /^(?:javascript|vbscript):/i.test(clean) || /^data:(?:image\/svg\+xml|text\/)/i.test(clean)) return null;
  if (clean.startsWith("/api/artifact/raw?") || clean.startsWith("/api/workspace/image?")) return { kind: "local", url: clean };
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(clean)) return { kind: "data", url: clean.replace(/\s+/g, "") };
  if (isPreviewableImagePath(clean)) return { kind: "local", url: `/api/workspace/image?path=${encodeURIComponent(clean)}${threadId ? `&thread_id=${encodeURIComponent(threadId)}` : ""}` };
  if (/^https?:\/\//i.test(clean)) return { kind: "external", url: clean };
  return null;
}
