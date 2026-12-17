export function buildCompositeMarkdown(): string {
  const tableHeader = "| " + Array.from({ length: 8 }, (_, c) => `H${c}`).join(" | ") + " |";
  const tableSep = "|" + Array.from({ length: 8 }, () => ":--").join("|") + "|";
  const tableRows = Array.from({ length: 50 }, (_, r) => "| " + Array.from({ length: 8 }, (_, c) => `r${r}c${c}`).join(" | ") + " |").join("\n");
  return [
    "# ",
    "## 标题二",
    "### ",
    "#### 标题四",
    "",
    "普通段落第一行",
    "普通段落第二行",
    "",
    "- ",
    "- alpha",
    "  - nested-a",
    "  - nested-b",
    "* ",
    "* beta",
    "1. ",
    "1. first",
    "2. second",
    "",
    "- [ ] ",
    "- [x] done-task",
    "- [ ] todo-task",
    "",
    "> 引用一",
    "> 引用二",
    "",
    "---",
    "",
    tableHeader,
    tableSep,
    tableRows,
    "",
    "```ts",
    "const a = 1;",
    "```",
    "",
    "```diff",
    "- old line",
    "+ new line",
    "",
    "结尾段落",
  ].join("\n") + "\r\n额外\r\n回车\rfixed\r";
}

export function buildLargeStreamingMarkdown(): string {
  const parts: string[] = [];
  for (let h = 1; h <= 30; h++) {
    parts.push(`${"#".repeat((h % 3) + 1)} 章节 ${h}\n\n段落 ${h} 内容\n\n`);
  }
  const header = "| " + Array.from({ length: 6 }, (_, c) => `H${c}`).join(" | ") + " |";
  const sep = "|" + Array.from({ length: 6 }, () => " --- ").join("|") + "|";
  const rows = Array.from({ length: 100 }, (_, r) => "| " + Array.from({ length: 6 }, (_, c) => `r${r}c${c}`).join(" | ") + " |").join("\n");
  return parts.join("") + header + "\n" + sep + "\n" + rows + "\n\n收尾\n";
}
