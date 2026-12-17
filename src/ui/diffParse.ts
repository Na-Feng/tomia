export interface IntralineSpan {
  start: number;
  end: number;
}

export interface ParsedDiffRow {
  kind: "hunk" | "meta" | "add" | "del" | "ctx";
  oldNo?: number;
  newNo?: number;
  hunkIndex?: number;
  tokenIndex?: number;
  highlights?: IntralineSpan[];
  content: string;
}

export interface ParsedDiffFile {
  file: string;
  oldFile?: string;
  rows: ParsedDiffRow[];
  codeLines: string[];
}

function unescapeGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"'))) return trimmed;
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next >= "0" && next <= "7") {
        const oct = inner.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(parseInt(oct, 8));
          i += 3;
          continue;
        }
      }
      const escMap: Record<string, number> = { n: 10, r: 13, t: 9, "\\": 92, '"': 34, b: 8, f: 12 };
      if (escMap[next] !== undefined) {
        bytes.push(escMap[next]!);
        i += 1;
        continue;
      }
    }
    const ch = inner.codePointAt(i)!;
    if (ch > 0xffff) i += 1;
    const encoded = new TextEncoder().encode(String.fromCodePoint(ch));
    for (const b of encoded) bytes.push(b);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
}

function parseDiffGitHeader(line: string): { oldFile: string; newFile: string } {
  const body = line.slice("diff --git ".length);
  const quoted = /^"((?:[^"\\]|\\.)+)" "((?:[^"\\]|\\.)+)"$/.exec(body);
  if (quoted) {
    const a = unescapeGitPath(`"${quoted[1]}"`).replace(/^a\//, "");
    const b = unescapeGitPath(`"${quoted[2]}"`).replace(/^b\//, "");
    return { oldFile: a, newFile: b };
  }
  const idx = body.indexOf(" b/");
  if (body.startsWith("a/") && idx > 2) {
    const a = body.slice(2, idx);
    const b = body.slice(idx + 3);
    if (a === b) return { oldFile: a, newFile: b };
    const lastIdx = body.lastIndexOf(" b/");
    return { oldFile: body.slice(2, lastIdx), newFile: body.slice(lastIdx + 3) };
  }
  return { oldFile: body, newFile: body };
}

function parseHeaderPath(line: string, prefix: "--- " | "+++ "): string | null {
  const rest = line.slice(prefix.length).replace(/\t.*$/, "");
  if (rest === "/dev/null") return null;
  const decoded = unescapeGitPath(rest);
  if (prefix === "--- " && decoded.startsWith("a/")) return decoded.slice(2);
  if (prefix === "+++ " && decoded.startsWith("b/")) return decoded.slice(2);
  return decoded;
}

function diffHeaderNote(line: string): string | null | undefined {
  if (line.startsWith("rename from ")) return `原路径：${unescapeGitPath(line.slice(12))}`;
  if (line.startsWith("copy from ")) return `复制自：${unescapeGitPath(line.slice(10))}`;
  if (line.startsWith("old mode ")) return `原权限：${line.slice(9)}`;
  if (line.startsWith("new mode ")) return `新权限：${line.slice(9)}`;
  if (line.startsWith("Binary files ") || line === "GIT binary patch") return "二进制文件，无法显示文本 Diff";
  if (/^(index |--- |\+\+\+ |new file mode |deleted file mode |similarity index |dissimilarity index |rename to |copy to )/.test(line)) return null;
  return undefined;
}

function tokenizeIntraline(text: string): string[] {
  return text.match(/[A-Za-z0-9_]+|\s+|[^\w\s]/g) ?? [];
}

export function computeWordDiff(oldText: string, newText: string): { oldSpans: IntralineSpan[]; newSpans: IntralineSpan[] } {
  if (!oldText || !newText || oldText === newText || oldText.length > 600 || newText.length > 600) {
    return { oldSpans: [], newSpans: [] };
  }
  const a = tokenizeIntraline(oldText);
  const b = tokenizeIntraline(newText);
  if (a.length > 160 || b.length > 160) {
    let pre = 0;
    const minLen = Math.min(oldText.length, newText.length);
    while (pre < minLen && oldText[pre] === newText[pre]) pre += 1;
    let suf = 0;
    while (suf < minLen - pre && oldText[oldText.length - 1 - suf] === newText[newText.length - 1 - suf]) suf += 1;
    const oldEnd = oldText.length - suf;
    const newEnd = newText.length - suf;
    return {
      oldSpans: oldEnd > pre ? [{ start: pre, end: oldEnd }] : [],
      newSpans: newEnd > pre ? [{ start: pre, end: newEnd }] : [],
    };
  }
  let pre = 0;
  const minTok = Math.min(a.length, b.length);
  while (pre < minTok && a[pre] === b[pre]) pre += 1;
  let suf = 0;
  while (suf < minTok - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1;

  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  const m = midA.length;
  const n = midB.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j -= 1) {
      row[j] = midA[i] === midB[j] ? (nextRow[j + 1]! + 1) : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }
  const matchedA = new Uint8Array(m);
  const matchedB = new Uint8Array(n);
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      matchedA[i] = 1;
      matchedB[j] = 1;
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }

  const collect = (tokens: string[], matched: Uint8Array): IntralineSpan[] => {
    const spans: IntralineSpan[] = [];
    let offset = 0;
    for (let k = 0; k < pre; k += 1) offset += tokens[k]!.length;
    for (let k = 0; k < matched.length; k += 1) {
      const len = tokens[pre + k]!.length;
      if (!matched[k]) {
        const last = spans[spans.length - 1];
        if (last && last.end === offset) last.end = offset + len;
        else spans.push({ start: offset, end: offset + len });
      }
      offset += len;
    }
    return spans;
  };
  return { oldSpans: collect(a, matchedA), newSpans: collect(b, matchedB) };
}

function attachIntralineHighlights(rows: ParsedDiffRow[]): void {
  let i = 0;
  while (i < rows.length) {
    if (rows[i]!.kind !== "del") { i += 1; continue; }
    const delStart = i;
    while (i < rows.length && rows[i]!.kind === "del") i += 1;
    const addStart = i;
    while (i < rows.length && rows[i]!.kind === "add") i += 1;
    const pairs = Math.min(addStart - delStart, i - addStart);
    for (let k = 0; k < pairs; k += 1) {
      const d = rows[delStart + k]!;
      const a = rows[addStart + k]!;
      const { oldSpans, newSpans } = computeWordDiff(d.content, a.content);
      if (oldSpans.length) d.highlights = oldSpans;
      if (newSpans.length) a.highlights = newSpans;
    }
  }
}

export function parseUnifiedDiff(raw: string): ParsedDiffFile[] {
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let inHeader = false;
  let oldLine = 0;
  let newLine = 0;
  let hunkCount = 0;
  const push = (row: ParsedDiffRow) => {
    if (!current) {
      current = { file: "", rows: [], codeLines: [] };
      files.push(current);
    }
    if (row.kind === "add" || row.kind === "del" || row.kind === "ctx") {
      row.tokenIndex = current.codeLines.length;
      current.codeLines.push(row.content);
    }
    current.rows.push(row);
  };
  for (const line of raw.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const parsed = parseDiffGitHeader(line);
      current = { file: parsed.newFile, ...(parsed.oldFile !== parsed.newFile ? { oldFile: parsed.oldFile } : {}), rows: [], codeLines: [] };
      files.push(current);
      inHeader = true;
      hunkCount = 0;
      continue;
    }
    if (line.startsWith("@@")) {
      const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
      if (h) {
        oldLine = Number(h[1]);
        newLine = Number(h[2]);
      }
      inHeader = false;
      push({ kind: "hunk", hunkIndex: hunkCount++, content: line });
      continue;
    }
    if (inHeader) {
      if (line.startsWith("--- ") && current) {
        const p = parseHeaderPath(line, "--- ");
        if (p) current.oldFile = p;
      } else if (line.startsWith("+++ ") && current) {
        const p = parseHeaderPath(line, "+++ ");
        if (p) current.file = p;
        else if (current.oldFile) current.file = current.oldFile;
      } else if (line.startsWith("rename to ") && current) {
        current.file = unescapeGitPath(line.slice(10));
      }
      const note = diffHeaderNote(line);
      if (note) push({ kind: "meta", content: note });
      if (note !== undefined) continue;
    }
    if (line.startsWith("\\")) {
      push({ kind: "meta", content: "文件末尾无换行" });
    } else if (line.startsWith("+")) {
      push({ kind: "add", newNo: newLine++, content: line.slice(1) });
    } else if (line.startsWith("-")) {
      push({ kind: "del", oldNo: oldLine++, content: line.slice(1) });
    } else if (line.length > 0 || (current?.rows.length ?? 0) > 0) {
      push({ kind: "ctx", oldNo: oldLine++, newNo: newLine++, content: line.startsWith(" ") ? line.slice(1) : line });
    }
  }
  for (const file of files) attachIntralineHighlights(file.rows);
  return files;
}

export interface SplitDiffCell {
  kind: "add" | "del" | "ctx" | "empty";
  lineNo?: number;
  tokenIndex?: number;
  highlights?: IntralineSpan[];
  content: string;
}

export type SplitDiffRow =
  | { kind: "hunk"; hunkIndex?: number; content: string }
  | { kind: "meta"; content: string }
  | { kind: "pair"; left: SplitDiffCell; right: SplitDiffCell };

export function buildSplitDiffRows(rows: ParsedDiffRow[]): SplitDiffRow[] {
  const out: SplitDiffRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i]!;
    if (row.kind === "hunk") {
      out.push({ kind: "hunk", hunkIndex: row.hunkIndex, content: row.content });
      i += 1;
      continue;
    }
    if (row.kind === "meta") {
      out.push({ kind: "meta", content: row.content });
      i += 1;
      continue;
    }
    if (row.kind === "ctx") {
      out.push({
        kind: "pair",
        left: { kind: "ctx", lineNo: row.oldNo, tokenIndex: row.tokenIndex, content: row.content },
        right: { kind: "ctx", lineNo: row.newNo, tokenIndex: row.tokenIndex, content: row.content },
      });
      i += 1;
      continue;
    }
    const dels: ParsedDiffRow[] = [];
    const adds: ParsedDiffRow[] = [];
    while (i < rows.length && rows[i]!.kind === "del") dels.push(rows[i++]!);
    while (i < rows.length && rows[i]!.kind === "add") adds.push(rows[i++]!);
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      const d = dels[k];
      const a = adds[k];
      out.push({
        kind: "pair",
        left: d ? { kind: "del", lineNo: d.oldNo, tokenIndex: d.tokenIndex, highlights: d.highlights, content: d.content } : { kind: "empty", content: "" },
        right: a ? { kind: "add", lineNo: a.newNo, tokenIndex: a.tokenIndex, highlights: a.highlights, content: a.content } : { kind: "empty", content: "" },
      });
    }
  }
  return out;
}
