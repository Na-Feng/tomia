export type CodeTokenKind = "kw" | "str" | "num" | "com" | "key" | "tag" | "fn" | "type" | "flag" | "var" | "op";

export interface CodeToken {
  text: string;
  kind?: CodeTokenKind;
}

const JS_KW = "await|async|break|case|catch|class|const|else|export|extends|finally|for|from|function|if|import|interface|let|new|null|return|static|super|switch|this|throw|try|type|typeof|undefined|var|void|while|yield|true|false|as|in|of|readonly|private|public|protected|implements|abstract|enum";
const EXTRA_KW: Record<string, string> = {
  rust: "as|break|const|crate|else|enum|extern|false|fn|for|if|impl|in|let|loop|match|mod|mut|pub|ref|return|self|Self|static|struct|trait|true|type|unsafe|use|where|while|async|await",
  go: "break|case|chan|const|continue|default|defer|else|for|func|go|if|import|interface|map|package|range|return|select|struct|switch|type|var|true|false|nil",
  c: "auto|break|case|char|const|continue|default|do|double|else|enum|extern|float|for|if|inline|int|long|return|short|sizeof|static|struct|switch|typedef|union|unsigned|void|while|bool|true|false|nullptr",
  cpp: "auto|bool|break|case|catch|class|const|constexpr|continue|delete|do|double|else|enum|false|float|for|if|inline|int|long|namespace|new|nullptr|private|protected|public|return|short|sizeof|static|struct|switch|template|this|throw|true|try|typedef|typename|union|unsigned|using|virtual|void|while",
  java: "abstract|boolean|break|byte|case|catch|class|const|continue|default|do|double|else|enum|extends|final|finally|float|for|if|implements|import|instanceof|int|interface|long|new|package|private|protected|public|return|short|static|super|switch|this|throw|throws|try|void|while|true|false|null",
  kotlin: "as|break|class|continue|do|else|false|for|fun|if|in|interface|is|null|object|package|return|super|this|throw|true|try|typealias|typeof|val|var|when|while|data|sealed|suspend|companion|init|constructor|override|private|protected|public|internal|import",
  swift: "associatedtype|class|deinit|enum|extension|fileprivate|func|import|init|inout|internal|let|open|operator|private|protocol|public|rethrows|static|struct|subscript|typealias|var|break|case|continue|default|defer|do|else|fallthrough|for|guard|if|in|repeat|return|switch|where|while|as|Any|catch|false|is|nil|super|self|Self|throw|throws|true|try",
  csharp: "abstract|as|base|bool|break|byte|case|catch|char|checked|class|const|continue|decimal|default|delegate|do|double|else|enum|event|explicit|extern|false|finally|fixed|float|for|foreach|goto|if|implicit|in|int|interface|internal|is|lock|long|namespace|new|null|object|operator|out|override|params|private|protected|public|readonly|ref|return|sbyte|sealed|short|sizeof|stackalloc|static|string|struct|switch|this|throw|true|try|typeof|uint|ulong|unchecked|unsafe|ushort|using|virtual|void|volatile|while|var|async|await|record",
  ruby: "alias|and|begin|BEGIN|break|case|class|def|defined|do|else|elsif|end|END|ensure|false|for|if|in|module|next|nil|not|or|redo|rescue|retry|return|self|super|then|true|undef|unless|until|when|while|yield|require|require_relative|attr_accessor|attr_reader|attr_writer|private|protected|public",
  python: "and|as|assert|async|await|break|class|continue|def|del|elif|else|except|False|finally|for|from|global|if|import|in|is|lambda|None|nonlocal|not|or|pass|raise|return|True|try|while|with|yield",
  bash: "case|do|done|elif|else|esac|fi|for|function|if|in|then|until|while|echo|cd|export|local|readonly|return|shift|source|eval|exec|set|unset|sudo",
  sql: "select|insert|update|delete|from|where|join|on|group|order|by|limit|as|and|or|not|null|is|in|create|table|values|set|into|case|when|then|else|end|left|right|inner|outer|distinct|having|union",
  php: "abstract|and|array|as|break|callable|case|catch|class|clone|const|continue|declare|default|do|echo|else|elseif|empty|enddeclare|endfor|endforeach|endif|endswitch|endwhile|extends|final|finally|fn|for|foreach|function|global|goto|if|implements|include|include_once|instanceof|insteadof|interface|isset|list|match|namespace|new|or|print|private|protected|public|readonly|require|require_once|return|static|switch|throw|trait|try|unset|use|var|while|xor|yield|true|false|null",
  dockerfile: "FROM|RUN|CMD|ENTRYPOINT|COPY|ADD|WORKDIR|EXPOSE|ENV|ARG|USER|VOLUME|LABEL|HEALTHCHECK|SHELL|ONBUILD|STOPSIGNAL",
  ini: "true|false|null|yes|no|on|off",
};

export function normalizeCodeLang(lang: string): string {
  const key = lang.trim().toLowerCase().replace(/^language-/, "");
  const aliases: Record<string, string> = {
    py: "python", shell: "bash", sh: "bash", zsh: "bash", shellscript: "bash", console: "bash", yml: "yaml", tsx: "ts", jsx: "js",
    typescript: "ts", javascript: "js", htm: "html", svg: "xml", jsonc: "json", "c++": "cpp", cc: "cpp", cxx: "cpp",
    cs: "csharp", "c#": "csharp", rb: "ruby", kt: "kotlin", env: "ini", dotenv: "ini", properties: "ini", conf: "ini", docker: "dockerfile",
  };
  return aliases[key] ?? key;
}

function push(out: CodeToken[], text: string, kind?: CodeTokenKind): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) last.text += text;
  else out.push({ text, ...(kind ? { kind } : {}) });
}

function scan(code: string, re: RegExp, classify: (m: RegExpExecArray) => CodeTokenKind | undefined): CodeToken[] {
  const out: CodeToken[] = [];
  let last = 0;
  re.lastIndex = 0;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    push(out, code.slice(last, m.index));
    push(out, m[0], classify(m));
    last = re.lastIndex;
    if (m[0] === "") re.lastIndex++;
  }
  push(out, code.slice(last));
  return out;
}

function commonKind(text: string, kwTest: RegExp, keyRe?: RegExp): CodeTokenKind {
  if (/^(?:\/\/|\/\*|--|#)/.test(text)) return "com";
  if (text.startsWith("@")) return "tag";
  if (/^["'`]/.test(text)) return "str";
  if (keyRe?.test(text)) return "key";
  if (/^-?\d/.test(text)) return "num";
  if (kwTest.test(text)) return "kw";
  if (/^[A-Z][A-Za-z0-9_]*$/.test(text)) return "type";
  return "fn";
}

function kwRe(words: string): string {
  return `\\b(?:${words})\\b`;
}

function tokenizeJson(code: string): CodeToken[] {
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b(?:true|false|null)\b)/g;
  const out = scan(code, re, (m) => m[0].startsWith("//") || m[0].startsWith("/*") ? "com" : m[0].startsWith("\"") ? "str" : /^(?:true|false|null)/.test(m[0]) ? "kw" : "num");
  for (let i = 0; i < out.length; i++) {
    if (out[i]!.kind !== "str") continue;
    let j = i + 1;
    if (out[j] && !out[j]!.kind && /^\s+$/.test(out[j]!.text)) j++;
    if (out[j]?.text.startsWith(":")) out[i]!.kind = "key";
  }
  return out;
}

function tokenizeMarkup(code: string): CodeToken[] {
  const re = /(<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|"[^"\n]*"|'[^'\n]*'|<\/?[A-Za-z][\w:-]*|\/?>|[A-Za-z_][\w:-]*(?=\s*=))/g;
  return scan(code, re, (m) => {
    const t = m[0];
    if (t.startsWith("<!--")) return "com";
    if (/^<\/?[A-Za-z]/.test(t) || /^\/?>$/.test(t) || t.startsWith("<!DOCTYPE")) return "tag";
    if (/^[A-Za-z_][\w:-]*$/.test(t)) return "key";
    return "str";
  });
}

function tokenizeCss(code: string): CodeToken[] {
  const re = /(\/\*[\s\S]*?\*\/|\/\/[^\n]*|@[\w-]+|[A-Za-z_][\w-]*(?=\s*:)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|-?\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms)?\b)/g;
  return scan(code, re, (m) => m[0].startsWith("/*") || m[0].startsWith("//") ? "com" : m[0].startsWith("@") ? "kw" : /^[A-Za-z_][\w-]*$/.test(m[0]) ? "key" : m[0].startsWith("\"") || m[0].startsWith("'") ? "str" : "num");
}

function tokenizeYaml(code: string): CodeToken[] {
  const re = /([#;][^\n]*|[A-Za-z_][\w.-]*(?=\s*[:=])|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b(?:true|false|null|yes|no|on|off)\b|-?\b\d+(?:\.\d+)?\b)/gi;
  return scan(code, re, (m) => m[0].startsWith("#") || m[0].startsWith(";") ? "com" : /^[A-Za-z_][\w.-]*$/.test(m[0]) && !/^(?:true|false|null|yes|no|on|off)$/i.test(m[0]) ? "key" : m[0].startsWith("\"") || m[0].startsWith("'") ? "str" : /^(?:true|false|null|yes|no|on|off)$/i.test(m[0]) ? "kw" : "num");
}

function tokenizeSql(code: string): CodeToken[] {
  const kwTest = new RegExp(`^(?:${EXTRA_KW.sql!})$`, "i");
  const re = new RegExp(`(--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/|'(?:''|[^'\\n])*'|"(?:\\.|[^"\\n])*"|${kwRe(EXTRA_KW.sql!)}|\\b\\d+(?:\\.\\d+)?\\b)`, "gi");
  return scan(code, re, (m) => commonKind(m[0], kwTest));
}

function tokenizePython(code: string): CodeToken[] {
  const kwTest = new RegExp(`^(?:${EXTRA_KW.python!})$`);
  const re = new RegExp(`(#[^\\n]*|"""[\\s\\S]*?"""|'''[\\s\\S]*?'''|"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|@[\\w.]+|${kwRe(EXTRA_KW.python!)}|\\b[a-z_][A-Za-z0-9_]*(?=\\s*\\()|\\b[A-Z][A-Za-z0-9_]*\\b|\\b\\d+(?:\\.\\d+)?\\b)`, "g");
  return scan(code, re, (m) => commonKind(m[0], kwTest));
}

function tokenizeRuby(code: string): CodeToken[] {
  const kwTest = new RegExp(`^(?:${EXTRA_KW.ruby!})$`);
  const re = new RegExp(`(#[^\\n]*|"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|@[A-Za-z_]\\w*|:[A-Za-z_]\\w*|\\$\\w+|${kwRe(EXTRA_KW.ruby!)}|\\b[a-z_][A-Za-z0-9_]*[!?=]?(?=\\s*\\(|\\s)|\\b[A-Z][A-Za-z0-9_]*\\b|\\b\\d+(?:\\.\\d+)?\\b)`, "g");
  return scan(code, re, (m) => {
    const t = m[0];
    if (t.startsWith("@") || t.startsWith("$") || t.startsWith(":")) return "var";
    return commonKind(t, kwTest);
  });
}

function isShellCommandPosition(code: string, index: number): boolean {
  const before = code.slice(0, index);
  const prefix = before.slice(before.lastIndexOf("\n") + 1);
  return !prefix.trim() || /(?:&&|\|\||[|;&])\s*$/.test(prefix) || /(?:^|\s)sudo\s+$/.test(prefix);
}

function tokenizeShell(code: string): CodeToken[] {
  const kwTest = new RegExp(`^(?:${EXTRA_KW.bash!})$`);
  const re = new RegExp(`(#[^\\n]*|"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\\$\\{[A-Za-z_]\\w*\\}|\\$[A-Za-z_]\\w*|<[A-Za-z0-9_./:@%+-]+>|--?[A-Za-z][\\w-]*|&&|\\|\\||>>?|<|>|\\||;|${kwRe(EXTRA_KW.bash!)}|\\b\\d+(?:\\.\\d+)?\\b|[A-Za-z0-9_+./-]+)`, "g");
  return scan(code, re, (m) => {
    const t = m[0];
    const prev = m.index > 0 ? code[m.index - 1] : "";
    if (t.startsWith("#")) return !prev || /[\s;|&]/.test(prev) ? "com" : undefined;
    if (/^["']/.test(t)) return "str";
    if (t.startsWith("$")) return "key";
    if (/^<[^>\s]+>$/.test(t)) return "type";
    if (/^--?[A-Za-z]/.test(t)) return !prev || /\s/.test(prev) ? "flag" : undefined;
    if (/^(?:&&|\|\||>>?|<|>|\||;)$/.test(t)) return "op";
    if (/^-?\d/.test(t)) return "num";
    if (kwTest.test(t)) return "kw";
    if (/^[A-Za-z0-9_+./-]+$/.test(t) && isShellCommandPosition(code, m.index)) return "fn";
    return undefined;
  });
}

function tokenizePhp(code: string): CodeToken[] {
  const kwTest = new RegExp(`^(?:${EXTRA_KW.php!})$`, "i");
  const re = new RegExp(`(<\\?php|<\\?|\\?>|\\/\\/[^\\n]*|#[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/|"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\\$[A-Za-z_]\\w*|${kwRe(EXTRA_KW.php!)}|\\b[a-z_][A-Za-z0-9_]*(?=\\s*\\()|\\b[A-Z][A-Za-z0-9_]*\\b|\\b\\d+(?:\\.\\d+)?\\b)`, "g");
  return scan(code, re, (m) => {
    const t = m[0];
    if (/^<\?|^\?>$/.test(t)) return "tag";
    if (t.startsWith("$")) return "key";
    return commonKind(t, kwTest);
  });
}

function tokenizeDockerfile(code: string): CodeToken[] {
  const kwTest = new RegExp(`^(?:${EXTRA_KW.dockerfile!})$`);
  const re = new RegExp(`(#[^\\n]*|"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|${kwRe(EXTRA_KW.dockerfile!)}|\\$\\{?[A-Za-z_]\\w*\\}?|\\b\\d+(?:\\.\\d+)?\\b)`, "g");
  return scan(code, re, (m) => commonKind(m[0], kwTest, /^\$/));
}

function tokenizeCLike(code: string, lang: string): CodeToken[] {
  const words = lang === "ts" || lang === "js" ? JS_KW : EXTRA_KW[lang] ?? JS_KW;
  const kwTest = new RegExp(`^(?:${words})$`);
  const re = new RegExp(`(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/|"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`|@[A-Za-z_]\\w*|${kwRe(words)}|\\b[a-z_][A-Za-z0-9_]*(?=\\s*\\()|\\b[A-Z][A-Za-z0-9_]*\\b|\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b)`, "g");
  return scan(code, re, (m) => commonKind(m[0], kwTest));
}

export function tokenizeCode(code: string, lang: string): CodeToken[] {
  const normalized = normalizeCodeLang(lang);
  if (!code) return [];
  let out: CodeToken[];
  if (normalized === "json") out = tokenizeJson(code);
  else if (normalized === "sql") out = tokenizeSql(code);
  else if (normalized === "html" || normalized === "xml") out = tokenizeMarkup(code);
  else if (normalized === "css" || normalized === "scss" || normalized === "less") out = tokenizeCss(code);
  else if (normalized === "python") out = tokenizePython(code);
  else if (normalized === "bash") out = tokenizeShell(code);
  else if (normalized === "php") out = tokenizePhp(code);
  else if (normalized === "ruby") out = tokenizeRuby(code);
  else if (normalized === "dockerfile") out = tokenizeDockerfile(code);
  else if (normalized === "yaml" || normalized === "toml" || normalized === "ini") out = tokenizeYaml(code);
  else if (["ts", "js", "rust", "go", "c", "cpp", "java", "kotlin", "swift", "csharp"].includes(normalized)) out = tokenizeCLike(code, normalized);
  else out = [{ text: code }];
  return out.length ? out : [{ text: code }];
}


export function computeInlineDiff(current: string, other: string): { prefix: string; changed: string; suffix: string } {
  let start = 0;
  while (start < current.length && start < other.length && current[start] === other[start]) start++;
  let tail = 0;
  while (tail < current.length - start && tail < other.length - start && current[current.length - 1 - tail] === other[other.length - 1 - tail]) tail++;
  return {
    prefix: current.slice(0, start),
    changed: current.slice(start, current.length - tail),
    suffix: current.slice(current.length - tail),
  };
}

export type CodeBlockCategory = "shell" | "diff" | "code" | "text";

export function classifyCodeCategory(lang: string): CodeBlockCategory {
  const normalized = normalizeCodeLang(lang);
  if (normalized === "bash") return "shell";
  if (normalized === "diff" || normalized === "patch") return "diff";
  if (!normalized || normalized === "text" || normalized === "txt" || normalized === "plaintext") return "text";
  return "code";
}

export function formatCodeLangLabel(lang: string): string {
  const raw = lang.trim().toLowerCase().replace(/^language-/, "");
  const key = normalizeCodeLang(lang);
  const labels: Record<string, string> = {
    ts: "TypeScript", tsx: "TSX", js: "JavaScript", jsx: "JSX", php: "PHP", bash: "Shell", python: "Python", sql: "SQL",
    json: "JSON", yaml: "YAML", html: "HTML", xml: "XML", css: "CSS", scss: "SCSS", less: "Less", rust: "Rust", go: "Go",
    c: "C", cpp: "C++", csharp: "C#", java: "Java", kotlin: "Kotlin", swift: "Swift", ruby: "Ruby", dockerfile: "Dockerfile",
    diff: "Diff", patch: "Diff", markdown: "Markdown", md: "Markdown", graphql: "GraphQL", text: "text", txt: "text", plaintext: "text",
  };
  return labels[raw] ?? labels[key] ?? (lang.trim() || "text");
}

export function stripShellPrompts(code: string): string {
  const lines = code.split("\n");
  let commands = 0;
  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (!/^[$%] \S/.test(line)) return code;
    commands++;
  }
  if (!commands) return code;
  return lines.map((line) => /^[$%] (?=\S)/.test(line) ? line.slice(2) : line).join("\n");
}
