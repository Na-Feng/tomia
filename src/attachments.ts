import { inflateSync } from "node:zlib";
import type { ArtifactStore } from "./artifacts.js";
import type { ContextAttachment } from "./types.js";

export const MAX_TEXT_ATTACHMENT_BYTES = 2 * 1024 * 1024;
export const MAX_PDF_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".log", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".csv", ".tsv", ".xml", ".sql",
  ".html", ".htm", ".css", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".kt", ".swift",
  ".c", ".cc", ".cpp", ".h", ".hpp", ".sh", ".bash", ".zsh", ".ini", ".conf", ".diff", ".patch", ".svg", ".example",
]);

function extensionOf(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".env.example")) return ".example";
  const index = lower.lastIndexOf(".");
  return index >= 0 ? lower.slice(index) : "";
}

function hasNulByte(bytes: Buffer): boolean {
  return bytes.subarray(0, 8192).includes(0);
}

function decodePdfLiteral(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") { out += ch; continue; }
    const next = raw[++i];
    if (next === undefined) break;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "(" || next === ")" || next === "\\") out += next;
    else if (next >= "0" && next <= "7") {
      let oct = next;
      for (let j = 0; j < 2 && i + 1 < raw.length && raw[i + 1]! >= "0" && raw[i + 1]! <= "7"; j++) oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else if (next === "\n" || next === "\r") {
      if (next === "\r" && raw[i + 1] === "\n") i++;
    } else out += next;
  }
  return out;
}

function decodePdfHex(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  let out = "";
  for (let i = 0; i + 1 < clean.length; i += 2) {
    const code = parseInt(clean.slice(i, i + 2), 16);
    if (!Number.isNaN(code)) out += String.fromCharCode(code);
  }
  return out;
}

function extractTextOperators(content: string): string {
  const parts: string[] = [];
  for (const block of content.matchAll(/BT([\s\S]*?)ET/g)) {
    const body = block[1] ?? "";
    for (const op of body.matchAll(/\((?:\\.|[^\\()])*\)\s*Tj|\[(?:\\.|[^\]])*\]\s*TJ|<[0-9a-fA-F\s]+>\s*Tj/g)) {
      const token = op[0];
      if (token.endsWith("TJ")) {
        let text = "";
        for (const piece of token.matchAll(/\((?:\\.|[^\\()])*\)|<([0-9a-fA-F\s]+)>/g)) {
          const raw = piece[0];
          if (raw.startsWith("(")) text += decodePdfLiteral(raw.slice(1, -1));
          else if (raw.startsWith("<")) text += decodePdfHex(raw.slice(1, -1));
        }
        if (text) parts.push(text);
      } else if (token.startsWith("(")) {
        parts.push(decodePdfLiteral(token.slice(1, token.lastIndexOf(")"))));
      } else if (token.startsWith("<")) {
        parts.push(decodePdfHex(token.slice(1, token.lastIndexOf(">"))));
      }
    }
  }
  return parts.join("\n");
}

export function extractPdfText(bytes: Buffer): string {
  try {
    const raw = bytes.toString("latin1");
    const chunks: string[] = [];
    const streamRe = /stream\r?\n/g;
    let match: RegExpExecArray | null;
    while ((match = streamRe.exec(raw)) !== null) {
      const start = match.index + match[0].length;
      const end = raw.indexOf("endstream", start);
      if (end < 0) continue;
      const headerStart = Math.max(0, raw.lastIndexOf("obj", match.index) - 400);
      const header = raw.slice(headerStart, match.index);
      const streamBytes = bytes.subarray(start, end);
      try {
        if (header.includes("FlateDecode")) {
          chunks.push(extractTextOperators(inflateSync(streamBytes).toString("latin1")));
        } else if (!header.includes("Decode") || header.includes("/Filter") === false) {
          chunks.push(extractTextOperators(streamBytes.toString("latin1")));
        }
      } catch { /* skip undecodable stream */ }
    }
    if (chunks.length === 0) chunks.push(extractTextOperators(raw));
    return chunks.join("\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  } catch {
    return "";
  }
}

export function storeUploadedAttachment(bytes: Buffer, options: { name: string; mimeType?: string; artifacts: ArtifactStore; producer?: string }): ContextAttachment {
  if (bytes.length === 0) throw new Error("附件为空");
  const name = options.name.trim() || "attachment";
  const isPdf = extensionOf(name) === ".pdf" || bytes.subarray(0, 5).toString("latin1") === "%PDF-";
  let text: string;
  let kind: ContextAttachment["kind"];
  let note: string | undefined;
  if (isPdf) {
    if (bytes.length > MAX_PDF_ATTACHMENT_BYTES) throw new Error(`PDF 附件超过 ${MAX_PDF_ATTACHMENT_BYTES} 字节上限`);
    kind = "pdf";
    text = extractPdfText(bytes);
    if (!text.trim()) {
      note = "未提取到可读文本（可能为扫描件或加密 PDF）";
      text = `[PDF 文件 ${name} 未提取到可读文本，可能为扫描件或加密文档]`;
    }
  } else {
    if (bytes.length > MAX_TEXT_ATTACHMENT_BYTES) throw new Error(`附件超过 ${MAX_TEXT_ATTACHMENT_BYTES} 字节上限`);
    const ext = extensionOf(name);
    const mime = options.mimeType ?? "";
    const textMime = mime.startsWith("text/") || mime === "application/json";
    if (!TEXT_EXTENSIONS.has(ext) && !textMime) throw new Error(`不支持的附件类型：${ext || mime || "未知"}（支持文本/日志/代码/数据与 PDF）`);
    if (hasNulByte(bytes)) throw new Error("附件包含二进制内容，无法作为文本附加");
    kind = "file";
    text = bytes.toString("utf8");
  }
  const artifact = options.artifacts.put("attachment", text, options.producer ?? "user");
  return {
    uri: artifact.uri,
    name,
    kind,
    mime_type: isPdf ? "application/pdf" : (options.mimeType || "text/plain"),
    size: bytes.length,
    line_count: text.split("\n").length,
    preview: text.slice(0, 1200),
    truncated: text.length > 4000,
    ...(note ? { note } : {}),
  };
}

export function formatAttachmentsForPrompt(attachments: ContextAttachment[] | undefined, artifacts: ArtifactStore): string {
  if (!attachments || attachments.length === 0) return "";
  const blocks: string[] = [];
  let budget = 16000;
  for (const att of attachments) {
    if (budget <= 0) break;
    let content = att.preview;
    try {
      const slice = artifacts.get(att.uri, { limit: 200 });
      if (slice.text) content = slice.text;
    } catch { /* fall back to preview */ }
    content = content.slice(0, Math.min(4000, budget));
    budget -= content.length;
    const note = att.note ? `\n[note: ${att.note}]` : "";
    const truncatedHint = att.truncated ? `\n(Use artifact_get on ${att.uri} for full content if truncated)` : "";
    blocks.push(`[Attached ${att.kind}: ${att.name} (${att.uri})]${note}\n${content}${truncatedHint}`);
  }
  return blocks.join("\n\n");
}
