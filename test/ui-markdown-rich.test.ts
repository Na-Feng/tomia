import { test } from "node:test";
import assert from "node:assert/strict";
import { isAsciiDiagram, isMermaidErrorSvg, isPreviewableImagePath, looksLikeMermaid, normalizeLatexDelimiters, parseCodeFenceMeta, parseMarkdownBlocks, sanitizeMarkdownImageSrc, splitStreamingMarkdown } from "../src/ui/markdown.js";
import { classifyCodeCategory, computeInlineDiff, formatCodeLangLabel, stripShellPrompts, tokenizeCode } from "../src/ui/codeHighlight.js";
import { highlightWithShikiAsync, resolveShikiLang } from "../src/ui/shikiHighlight.js";
import { advanceSmoothStreamLen } from "../src/ui/smoothStream.js";
import { buildFusionLeadSystemPrompt, PROGRESS_UPDATES_GUIDANCE, RICH_MARKDOWN_OUTPUT_GUIDANCE } from "../src/fusion-prompts.js";
import { parseUnifiedDiff } from "../src/ui/diffParse.js";

test("markdown parses headings callouts alignments math and images", () => {
  const headings = parseMarkdownBlocks("# 一\n\n## 二\n\n### 三\n\n#### 四\n\n##### 五\n\n###### 六");
  assert.deepEqual(headings.map((b) => b.kind === "heading" ? b.level : 0), [1, 2, 3, 4, 5, 6]);
  for (const variant of ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"] as const) {
    const [block] = parseMarkdownBlocks(`> [!${variant}]\n> 内容`);
    assert.equal(block?.kind, "callout");
    if (block?.kind === "callout") assert.equal(block.variant, variant.toLowerCase());
  }
  const [table] = parseMarkdownBlocks("| A | B | C |\n| --- | :---: | ---: |\n| 1 | 2 | 3 |");
  assert.equal(table?.kind, "table");
  if (table?.kind === "table") assert.deepEqual(table.aligns, ["left", "center", "right"]);
  const [single] = parseMarkdownBlocks("$$x+1$$");
  assert.deepEqual(single, { kind: "math", tex: "x+1" });
  const [multi] = parseMarkdownBlocks("$$\n\\int_0^1 x dx\n$$");
  assert.equal(multi?.kind, "math");
  if (multi?.kind === "math") assert.equal(multi.tex, "\\int_0^1 x dx");
  const [image] = parseMarkdownBlocks("![示意图](images/a.png)");
  assert.deepEqual(image, { kind: "image", alt: "示意图", src: "images/a.png" });
});

test("streaming math freezes byte-identically and unclosed base64 image becomes loading without leak", () => {
  const raw = "前文\n\n$$\na+b\n$$\n\n后文\n";
  let prev: string[] = [];
  for (let i = 1; i <= raw.length; i++) {
    const { frozen } = splitStreamingMarkdown(raw.slice(0, i));
    for (let j = 0; j < prev.length; j++) assert.equal(frozen[j], prev[j]);
    prev = frozen;
  }
  const payload = "A".repeat(2048);
  const streaming = `![图](data:image/png;base64,${payload.slice(0, 100)}\n${payload.slice(100)}`;
  const blocks = parseMarkdownBlocks(streaming);
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0], { kind: "image_loading", alt: "图" });
  assert.ok(!JSON.stringify(blocks).includes(payload.slice(0, 32)));
});

test("image path classifier and sanitizer enforce local data external and unsafe boundaries", () => {
  for (const path of ["a.png", "img/b.jpg", "x/y/c.webp", "d.gif", "e.svg"]) assert.equal(isPreviewableImagePath(path), true, path);
  for (const path of ["../a.png", "/tmp/a.png", "https://x.test/a.png", "C:/a.png", "a.txt"]) assert.equal(isPreviewableImagePath(path), false, path);
  assert.deepEqual(sanitizeMarkdownImageSrc("img/a.png", "t 1"), { kind: "local", url: "/api/workspace/image?path=img%2Fa.png&thread_id=t%201" });
  assert.equal(sanitizeMarkdownImageSrc("/api/artifact/raw?uri=x")?.kind, "local");
  assert.equal(sanitizeMarkdownImageSrc("data:image/png;base64,AAAA")?.kind, "data");
  assert.equal(sanitizeMarkdownImageSrc("https://example.com/a.png")?.kind, "external");
  for (const bad of ["javascript:alert(1)", "vbscript:msgbox(1)", "data:image/svg+xml;base64,AAAA", "../x.png", ""]) assert.equal(sanitizeMarkdownImageSrc(bad), null, bad);
});

test("tokenizeCode classifies major language constructs and round-trips losslessly", () => {
  const samples: Record<string, string> = {
    json: '{"key": "value", "n": 12.5, "ok": true, "no": null // comment\n}',
    sql: "SELECT a, 'x' FROM t WHERE a > 1 -- note",
    python: '@decorator\ndef f():\n    """triple doc"""\n    return 42',
    html: '<div class="box">hello</div>',
    css: "@media screen { color: red; width: 10px; }",
    bash: 'echo $HOME # comment',
    yaml: "enabled: true\ncount: 3 # note",
    ts: "const answer: number = 42 // note",
    rust: 'fn main() { let x = "x"; }',
    go: 'func main() { println("x") }',
    cpp: "class X { public: int x; };",
    java: "public class X { int x = 1; }",
  };
  for (const [lang, code] of Object.entries(samples)) {
    const tokens = tokenizeCode(code, lang);
    assert.equal(tokens.map((token) => token.text).join(""), code, `${lang} lossless`);
    assert.ok(tokens.some((token) => token.kind), `${lang} has highlight`);
  }
  assert.ok(tokenizeCode(samples.json!, "json").some((t) => t.kind === "key" && t.text === '"key"'));
  assert.ok(tokenizeCode(samples.sql!, "sql").some((t) => t.kind === "kw" && /^select$/i.test(t.text)));
  assert.ok(tokenizeCode(samples.python!, "python").some((t) => t.kind === "tag"));
  assert.ok(tokenizeCode(samples.python!, "python").some((t) => t.kind === "str" && t.text.includes("triple")));
  assert.ok(tokenizeCode(samples.html!, "html").some((t) => t.kind === "tag"));
  assert.ok(tokenizeCode(samples.html!, "html").some((t) => t.kind === "key" && t.text === "class"));
  assert.ok(tokenizeCode(samples.css!, "css").some((t) => t.kind === "kw" && t.text.startsWith("@")));
  assert.ok(tokenizeCode(samples.css!, "css").some((t) => t.kind === "key" && t.text === "color"));
  assert.ok(tokenizeCode(samples.bash!, "bash").some((t) => t.kind === "key" && t.text === "$HOME"));
  assert.ok(tokenizeCode(samples.yaml!, "yaml").some((t) => t.kind === "key" && t.text === "enabled"));
  for (const [lang, kw] of [["ts", "const"], ["rust", "fn"], ["go", "func"]] as const) {
    assert.ok(tokenizeCode(samples[lang]!, lang).some((t) => t.kind === "kw" && t.text === kw));
  }
});



test("latex delimiter normalization converts display and inline math without touching code", () => {
  assert.equal(normalizeLatexDelimiters("公式 \\[x+1\\] 与 \\(y^2\\)"), "公式 \n$$\nx+1\n$$\n 与 $y^2$");
  const fenced = "```text\n\\[x+1\\] \\(y^2\\)\n```";
  assert.equal(normalizeLatexDelimiters(fenced), fenced);
  assert.equal(normalizeLatexDelimiters("`\\(x+1\\)`"), "`\\(x+1\\)`");
  const [math] = parseMarkdownBlocks("\\[\n\\int_0^1 x dx\n\\]");
  assert.equal(math?.kind, "math");
});

test("math latex tex mmd and unlabelled mermaid fences resolve semantic block kinds", () => {
  for (const lang of ["math", "latex", "tex", "katex"]) {
    const [block] = parseMarkdownBlocks(`\`\`\`${lang}\nx+1\n\`\`\``);
    assert.deepEqual(block, { kind: "math", tex: "x+1" });
  }
  const [mmd] = parseMarkdownBlocks("```mmd\ngraph TD\nA-->B\n```");
  assert.equal(mmd?.kind, "code");
  if (mmd?.kind === "code") assert.equal(mmd.lang, "mermaid");
  const [auto] = parseMarkdownBlocks("```\nsequenceDiagram\nA->>B: hi\n```");
  assert.equal(auto?.kind, "code");
  if (auto?.kind === "code") assert.equal(auto.lang, "mermaid");
  assert.equal(looksLikeMermaid("graph TD\nA-->B"), true);
  const ascii = "+---+  +---+\n| A |->| B |\n+---+  +---+";
  assert.equal(isAsciiDiagram(ascii), true);
  const [plain] = parseMarkdownBlocks(`\`\`\`\n${ascii}\n\`\`\``);
  assert.equal(plain?.kind, "code");
  if (plain?.kind === "code") {
    assert.notEqual(plain.lang, "mermaid");
    assert.equal(classifyCodeCategory(plain.lang), "text");
  }
});

test("fence metadata filenames parse colon title and bare forms", () => {
  assert.deepEqual(parseCodeFenceMeta("ts:src/app.ts", ""), { lang: "ts", filename: "src/app.ts" });
  assert.deepEqual(parseCodeFenceMeta("ts", "title=\"src/app.ts\""), { lang: "ts", filename: "src/app.ts" });
  assert.deepEqual(parseCodeFenceMeta("ts", "src/app.ts"), { lang: "ts", filename: "src/app.ts" });
  const [block] = parseMarkdownBlocks("```ts:src/app.ts\nconst x = 1\n```");
  assert.equal(block?.kind, "code");
  if (block?.kind === "code") assert.equal(block.filename, "src/app.ts");
});

test("nested rich blocks inside lists and callouts and four-backtick fences parse structurally", () => {
  const [list] = parseMarkdownBlocks("- item\n\n  ```ts\n  const x = 1\n  ```\n\n  $$x+1$$\n- next");
  assert.equal(list?.kind, "ul");
  if (list?.kind === "ul") {
    assert.equal(list.items[0]?.blocks?.some((block) => block.kind === "code"), true);
    assert.equal(list.items[0]?.blocks?.some((block) => block.kind === "math"), true);
    assert.equal(list.items[0]?.blocks?.every((block) => block.kind !== "code" || !block.streaming), true);
  }
  const [callout] = parseMarkdownBlocks("> [!NOTE]\n> text\n>\n> ```ts\n> const x = 1\n> ```");
  assert.equal(callout?.kind, "callout");
  if (callout?.kind === "callout") {
    assert.deepEqual(callout.lines, ["text"]);
    assert.equal(callout.blocks?.some((block) => block.kind === "code" && !block.streaming), true);
  }
  const nested = "````markdown\n```ts\nconst x = 1\n```\n````";
  assert.deepEqual(splitStreamingMarkdown(nested), { frozen: [nested], active: "" });
  const [outer] = parseMarkdownBlocks(nested);
  assert.equal(outer?.kind, "code");
  if (outer?.kind === "code") {
    assert.equal(outer.lang, "markdown");
    assert.equal(outer.code, "```ts\nconst x = 1\n```");
  }
});

test("upgraded shell php helpers classify prompts flags comments categories and labels", () => {
  const shell = "php scripts/test.php --all # 列出分组";
  const bash = tokenizeCode(shell, "bash");
  assert.equal(bash.map((token) => token.text).join(""), shell);
  assert.ok(bash.some((token) => token.kind === "fn" && token.text === "php"));
  assert.ok(bash.some((token) => token.kind === "flag" && token.text === "--all"));
  assert.ok(bash.some((token) => token.kind === "com" && token.text.includes("列出分组")));
  assert.ok(tokenizeCode("echo $HOME # comment", "bash").some((token) => token.kind === "key" && token.text === "$HOME"));
  const phpSource = "<?php\nfinal class DemoService {\n  public function run(string $name): void { echo \"hi\"; }\n}\n?>";
  const php = tokenizeCode(phpSource, "php");
  assert.equal(php.map((token) => token.text).join(""), phpSource);
  assert.ok(php.some((token) => token.kind === "tag" && token.text === "<?php"));
  assert.ok(php.some((token) => token.kind === "kw" && token.text === "class"));
  assert.ok(php.some((token) => token.kind === "type" && token.text === "DemoService"));
  assert.ok(php.some((token) => token.kind === "key" && token.text === "$name"));
  assert.ok(php.some((token) => token.kind === "fn" && token.text === "run"));
  assert.equal(stripShellPrompts("$ npm test\n$ echo done\n"), "npm test\necho done\n");
  assert.equal(stripShellPrompts("$ npm test\nplain output"), "$ npm test\nplain output");
  assert.equal(classifyCodeCategory("zsh"), "shell");
  assert.equal(classifyCodeCategory("patch"), "diff");
  assert.equal(classifyCodeCategory(""), "text");
  assert.equal(classifyCodeCategory("php"), "code");
  assert.equal(formatCodeLangLabel("ts"), "TypeScript");
  assert.equal(formatCodeLangLabel("tsx"), "TSX");
  assert.equal(formatCodeLangLabel("sh"), "Shell");
  assert.equal(formatCodeLangLabel("csharp"), "C#");
  assert.equal(formatCodeLangLabel(""), "text");
});

test("computeInlineDiff keeps changed text from the current diff line in both directions", () => {
  assert.deepEqual(computeInlineDiff("const x = 1", "const x = 2"), { prefix: "const x = ", changed: "1", suffix: "" });
  assert.deepEqual(computeInlineDiff("const x = 2", "const x = 1"), { prefix: "const x = ", changed: "2", suffix: "" });
});

test("shiki async highlighter emits dual-theme multi-color lossless bash and php tokens", async () => {
  assert.equal(resolveShikiLang("sh"), "bash");
  assert.equal(resolveShikiLang("mmd"), "mermaid");
  for (const [lang, code] of [["bash", "php scripts/test.php --all # 列出分组"], ["php", "<?php\nfunction demo(string $name): void {\n  echo $name;\n}\n?>"]] as const) {
    const lines = await highlightWithShikiAsync(code, lang);
    assert.ok(lines, `${lang} lines`);
    assert.equal(lines!.map((line) => line.map((token) => token.content).join("")).join("\n"), code);
    const colored = lines!.flat().filter((token) => token.light && token.dark);
    assert.ok(colored.length > 2, `${lang} colored tokens`);
    assert.ok(new Set(colored.map((token) => token.light)).size > 2, `${lang} multiple light colors`);
    assert.ok(new Set(colored.map((token) => token.dark)).size > 2, `${lang} multiple dark colors`);
  }
});

test("rich markdown and progress update guidance reach interactive and fusion prompts", () => {
  const prompt = buildFusionLeadSystemPrompt("/tmp/project", "standard");
  assert.ok(prompt.includes(RICH_MARKDOWN_OUTPUT_GUIDANCE));
  assert.ok(prompt.includes(PROGRESS_UPDATES_GUIDANCE));
});

test("parseUnifiedDiff keeps line numbers aligned across no-newline marker", () => {
  const raw = [
    "diff --git a/a.ts b/a.ts",
    "index 111..222 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,2 +1,2 @@",
    " keep",
    "-old",
    "\\ No newline at end of file",
    "+new",
    "\\ No newline at end of file",
  ].join("\n");
  const [file] = parseUnifiedDiff(raw);
  assert.equal(file?.file, "a.ts");
  assert.deepEqual(file?.rows.map((r) => [r.kind, r.oldNo, r.newNo, r.content]), [
    ["hunk", undefined, undefined, "@@ -1,2 +1,2 @@"],
    ["ctx", 1, 1, "keep"],
    ["del", 2, undefined, "old"],
    ["meta", undefined, undefined, "文件末尾无换行"],
    ["add", undefined, 2, "new"],
    ["meta", undefined, undefined, "文件末尾无换行"],
  ]);
});

test("parseUnifiedDiff turns rename, mode and binary headers into notes", () => {
  const raw = [
    "diff --git a/old.ts b/new.ts",
    "similarity index 90%",
    "rename from old.ts",
    "rename to new.ts",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git a/run.sh b/run.sh",
    "old mode 100644",
    "new mode 100755",
    "diff --git a/logo.png b/logo.png",
    "index 333..444 100644",
    "Binary files a/logo.png and b/logo.png differ",
  ].join("\n");
  const files = parseUnifiedDiff(raw);
  assert.deepEqual(files.map((f) => f.file), ["new.ts", "run.sh", "logo.png"]);
  assert.deepEqual(files[0]?.rows.map((r) => r.kind), ["meta", "hunk", "del", "add"]);
  assert.equal(files[0]?.rows[0]?.content, "原路径：old.ts");
  assert.deepEqual(files[1]?.rows.map((r) => r.content), ["原权限：100644", "新权限：100755"]);
  assert.deepEqual(files[2]?.rows.map((r) => r.content), ["二进制文件，无法显示文本 Diff"]);
});

test("parseUnifiedDiff treats header-like content inside hunks as code", () => {
  const raw = ["diff --git a/a.md b/a.md", "@@ -1 +1 @@", "-index old", "+old mode on"].join("\n");
  const [file] = parseUnifiedDiff(raw);
  assert.deepEqual(file?.rows.map((r) => [r.kind, r.content]), [["hunk", "@@ -1 +1 @@"], ["del", "index old"], ["add", "old mode on"]]);
});

test("isMermaidErrorSvg ignores .error-text CSS rules in valid v12 SVGs and catches real error SVGs", () => {
  const validV12Svg = `<svg id="tomia-mermaid-1" viewBox="0 0 100 100"><style>#tomia-mermaid-1 .error-text{fill:#552222;stroke:#552222;}</style><g class="nodes"><rect width="40" height="20"/></g></svg>`;
  assert.equal(isMermaidErrorSvg(validV12Svg), false);
  assert.equal(isMermaidErrorSvg(`<svg aria-roledescription="error"><text class="error-text">Syntax error in text</text></svg>`), true);
  assert.equal(isMermaidErrorSvg(`<svg><text class="error-text">boom</text></svg>`), true);
  assert.equal(isMermaidErrorSvg(""), true);
});

test("advanceSmoothStreamLen paces bursts adaptively, snaps tiny tails, and never splits surrogate pairs", () => {
  const burst = "这是一段用于测试平滑输出缓冲的长文本内容，包含足够多的字符来验证逐帧追赶逻辑。";
  const step1 = advanceSmoothStreamLen(burst, 0, 16);
  assert.ok(step1 > 0 && step1 < burst.length, `expected partial advance, got ${step1}`);
  let pos = 0;
  for (let i = 0; i < 40 && pos < burst.length; i++) pos = advanceSmoothStreamLen(burst, pos, 16);
  assert.equal(pos, burst.length);
  assert.equal(advanceSmoothStreamLen("abcd", 2, 16), 4);
  const huge = "x".repeat(2000);
  assert.ok(advanceSmoothStreamLen(huge, 0, 16) >= 1000);
  const emojiText = "ab🚀cd";
  const afterEmoji = advanceSmoothStreamLen(emojiText, 0, 16);
  const sliced = emojiText.slice(0, afterEmoji);
  assert.ok(!/[\uD800-\uDBFF]$/.test(sliced), "must not end on unpaired high surrogate");
});
