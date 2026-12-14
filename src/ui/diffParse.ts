export interface ParsedDiffRow {
  kind: "hunk" | "meta" | "add" | "del" | "ctx";
  oldNo?: number;
  newNo?: number;
  content: string;
}

export interface ParsedDiffFile {
  file: string;
  rows: ParsedDiffRow[];
}

function diffHeaderNote(line: string): string | null | undefined {
  if (line.startsWith("rename from ")) return `原路径：${line.slice(12)}`;
  if (line.startsWith("copy from ")) return `复制自：${line.slice(10)}`;
  if (line.startsWith("old mode ")) return `原权限：${line.slice(9)}`;
  if (line.startsWith("new mode ")) return `新权限：${line.slice(9)}`;
  if (line.startsWith("Binary files ") || line === "GIT binary patch") return "二进制文件，无法显示文本 Diff";
  if (/^(index |--- |\+\+\+ |new file mode |deleted file mode |similarity index |dissimilarity index |rename to |copy to )/.test(line)) return null;
  return undefined;
}

export function parseUnifiedDiff(raw: string): ParsedDiffFile[] {
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let inHeader = false;
  let oldLine = 0;
  let newLine = 0;
  const push = (row: ParsedDiffRow) => {
    if (!current) {
      current = { file: "", rows: [] };
      files.push(current);
    }
    current.rows.push(row);
  };
  for (const line of raw.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      current = { file: m?.[2] ?? line, rows: [] };
      files.push(current);
      inHeader = true;
      continue;
    }
    if (line.startsWith("@@")) {
      const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
      if (h) {
        oldLine = Number(h[1]);
        newLine = Number(h[2]);
      }
      inHeader = false;
      push({ kind: "hunk", content: line });
      continue;
    }
    if (inHeader) {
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
  return files;
}
