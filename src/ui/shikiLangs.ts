export interface ShikiToken {
  content: string;
  light?: string;
  dark?: string;
  italic?: boolean;
  bold?: boolean;
}

export const SHIKI_LANG_IDS = [
  "typescript", "tsx", "javascript", "jsx", "php", "bash", "python", "go", "rust", "java", "kotlin", "swift",
  "c", "cpp", "csharp", "ruby", "sql", "json", "jsonc", "yaml", "toml", "html", "xml", "css", "scss", "less",
  "markdown", "dockerfile", "nginx", "graphql", "prisma", "vue", "svelte", "diff", "ini", "makefile",
  "powershell", "lua", "dart", "zig", "elixir", "scala", "hcl", "proto", "mermaid", "latex", "http", "csv",
  "perl", "r", "regex",
] as const;

export type ShikiLangId = (typeof SHIKI_LANG_IDS)[number];

const SHIKI_LANG_SET = new Set<string>(SHIKI_LANG_IDS);

const SHIKI_ALIASES: Record<string, ShikiLangId> = {
  ts: "typescript", js: "javascript", mjs: "javascript", cjs: "javascript", sh: "bash", zsh: "bash", shell: "bash", shellscript: "bash", console: "bash",
  py: "python", golang: "go", rs: "rust", kt: "kotlin", cs: "csharp", "c#": "csharp", rb: "ruby", yml: "yaml", htm: "html", svg: "xml",
  docker: "dockerfile", gql: "graphql", patch: "diff", dotenv: "ini", env: "ini", properties: "ini", conf: "ini", make: "makefile",
  ps1: "powershell", ex: "elixir", terraform: "hcl", tf: "hcl", protobuf: "proto", mmd: "mermaid", tex: "latex", "c++": "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp",
};

export function resolveShikiLang(lang: string): ShikiLangId | null {
  const key = lang.trim().toLowerCase().replace(/^language-/, "");
  const resolved = SHIKI_ALIASES[key] ?? key;
  return SHIKI_LANG_SET.has(resolved) ? (resolved as ShikiLangId) : null;
}
