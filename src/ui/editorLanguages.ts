import type { Extension } from "@codemirror/state";
import { RpcError } from "./api.js";
import type { FileLineEnding } from "./storeTypes.js";

export type EditorLanguageId =
  | "ts" | "tsx" | "js" | "jsx" | "json" | "markdown"
  | "html" | "css" | "python" | "yaml" | "rust"
  | "go" | "sql" | "xml" | "java" | "cpp";

export interface FileConflictPayload {
  path: string;
  diskEtag: string;
  diskMtimeMs: number;
  diskContent: string;
  diskLineEnding: FileLineEnding;
}

export interface ConflictDiffRow {
  kind: "ctx" | "del" | "add";
  text: string;
}

const EXT_TO_LANG: Record<string, EditorLanguageId> = {
  ts: "ts", mts: "ts", cts: "ts",
  tsx: "tsx",
  js: "js", mjs: "js", cjs: "js",
  jsx: "jsx",
  json: "json", jsonc: "json",
  md: "markdown", mdx: "markdown", markdown: "markdown",
  html: "html", htm: "html",
  css: "css", scss: "css", less: "css",
  py: "python", pyi: "python",
  yml: "yaml", yaml: "yaml",
  rs: "rust",
  go: "go",
  sql: "sql",
  xml: "xml", svg: "xml", plist: "xml",
  java: "java",
  c: "cpp", h: "cpp", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hxx: "cpp",
};

const languageCache = new Map<EditorLanguageId, Promise<Extension>>();

export function resolveEditorLanguageId(path: string): EditorLanguageId | null {
  const base = path.split("/").pop()?.toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1);
  return EXT_TO_LANG[ext] ?? null;
}

export function loadEditorLanguage(path: string): Promise<Extension | null> {
  const id = resolveEditorLanguageId(path);
  if (!id) return Promise.resolve(null);
  let pending = languageCache.get(id);
  if (!pending) {
    pending = createLanguageExtension(id);
    languageCache.set(id, pending);
  }
  return pending;
}

async function createLanguageExtension(id: EditorLanguageId): Promise<Extension> {
  switch (id) {
    case "ts": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: true });
    }
    case "tsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: true, jsx: true });
    }
    case "js": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript();
    }
    case "jsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ jsx: true });
    }
    case "json": {
      const { json } = await import("@codemirror/lang-json");
      return json();
    }
    case "markdown": {
      const { markdown } = await import("@codemirror/lang-markdown");
      return markdown();
    }
    case "html": {
      const { html } = await import("@codemirror/lang-html");
      return html();
    }
    case "css": {
      const { css } = await import("@codemirror/lang-css");
      return css();
    }
    case "python": {
      const { python } = await import("@codemirror/lang-python");
      return python();
    }
    case "yaml": {
      const { yaml } = await import("@codemirror/lang-yaml");
      return yaml();
    }
    case "rust": {
      const { rust } = await import("@codemirror/lang-rust");
      return rust();
    }
    case "go": {
      const { go } = await import("@codemirror/lang-go");
      return go();
    }
    case "sql": {
      const { sql } = await import("@codemirror/lang-sql");
      return sql();
    }
    case "xml": {
      const { xml } = await import("@codemirror/lang-xml");
      return xml();
    }
    case "java": {
      const { java } = await import("@codemirror/lang-java");
      return java();
    }
    case "cpp": {
      const { cpp } = await import("@codemirror/lang-cpp");
      return cpp();
    }
  }
}

export function normalizeEditorText(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

export function isEditorContentDirty(draft: string, saved: string): boolean {
  return normalizeEditorText(draft) !== normalizeEditorText(saved);
}

export function extractFileConflict(error: unknown): FileConflictPayload | null {
  const errObj = typeof error === "object" && error !== null ? error as Record<string, unknown> : null;
  const code = error instanceof RpcError ? error.code : (typeof errObj?.code === "number" ? errObj.code : undefined);
  const data = error instanceof RpcError ? error.data : errObj?.data;
  if (code !== -32009 || typeof data !== "object" || data === null) return null;
  const rec = data as Record<string, unknown>;
  if (rec.kind !== "file_conflict" || typeof rec.path !== "string" || typeof rec.disk_etag !== "string" || typeof rec.disk_content !== "string") {
    return null;
  }
  const ending = rec.disk_line_ending === "crlf" || rec.disk_line_ending === "lf" || rec.disk_line_ending === "none"
    ? rec.disk_line_ending
    : "lf";
  return {
    path: rec.path,
    diskEtag: rec.disk_etag,
    diskMtimeMs: typeof rec.disk_mtime_ms === "number" ? rec.disk_mtime_ms : 0,
    diskContent: rec.disk_content,
    diskLineEnding: ending,
  };
}

export function buildConflictDiffLines(diskContent: string, draftContent: string, maxMatrixLines = 400): ConflictDiffRow[] {
  const a = normalizeEditorText(diskContent).split("\n");
  const b = normalizeEditorText(draftContent).split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  const rows: ConflictDiffRow[] = [];
  if (start > 0) rows.push({ kind: "ctx", text: a[start - 1]! });
  if (midA.length * midB.length <= maxMatrixLines * maxMatrixLines) {
    const m = midA.length;
    const n = midB.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i]![j] = midA[i] === midB[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        rows.push({ kind: "ctx", text: midA[i]! });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        rows.push({ kind: "del", text: midA[i]! });
        i++;
      } else {
        rows.push({ kind: "add", text: midB[j]! });
        j++;
      }
    }
    while (i < m) rows.push({ kind: "del", text: midA[i++]! });
    while (j < n) rows.push({ kind: "add", text: midB[j++]! });
  } else {
    for (const line of midA.slice(0, 120)) rows.push({ kind: "del", text: line });
    if (midA.length > 120) rows.push({ kind: "del", text: `... (其余 ${midA.length - 120} 行已省略)` });
    for (const line of midB.slice(0, 120)) rows.push({ kind: "add", text: line });
    if (midB.length > 120) rows.push({ kind: "add", text: `... (其余 ${midB.length - 120} 行已省略)` });
  }
  if (endA + 1 < a.length) rows.push({ kind: "ctx", text: a[endA + 1]! });
  return rows;
}
