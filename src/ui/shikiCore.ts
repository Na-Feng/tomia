import { createHighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import type { HighlighterCore, LanguageInput, ThemedToken } from "shiki/types";
import { resolveShikiLang, type ShikiLangId, type ShikiToken } from "./shikiLangs.js";

export { resolveShikiLang, type ShikiToken };

type LangLoader = () => Promise<{ default: LanguageInput }>;

const SHIKI_LANG_LOADERS: Record<ShikiLangId, LangLoader> = {
  typescript: () => import("@shikijs/langs/typescript"),
  tsx: () => import("@shikijs/langs/tsx"),
  javascript: () => import("@shikijs/langs/javascript"),
  jsx: () => import("@shikijs/langs/jsx"),
  php: () => import("@shikijs/langs/php"),
  bash: () => import("@shikijs/langs/bash"),
  python: () => import("@shikijs/langs/python"),
  go: () => import("@shikijs/langs/go"),
  rust: () => import("@shikijs/langs/rust"),
  java: () => import("@shikijs/langs/java"),
  kotlin: () => import("@shikijs/langs/kotlin"),
  swift: () => import("@shikijs/langs/swift"),
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  csharp: () => import("@shikijs/langs/csharp"),
  ruby: () => import("@shikijs/langs/ruby"),
  sql: () => import("@shikijs/langs/sql"),
  json: () => import("@shikijs/langs/json"),
  jsonc: () => import("@shikijs/langs/jsonc"),
  yaml: () => import("@shikijs/langs/yaml"),
  toml: () => import("@shikijs/langs/toml"),
  html: () => import("@shikijs/langs/html"),
  xml: () => import("@shikijs/langs/xml"),
  css: () => import("@shikijs/langs/css"),
  scss: () => import("@shikijs/langs/scss"),
  less: () => import("@shikijs/langs/less"),
  markdown: () => import("@shikijs/langs/markdown"),
  dockerfile: () => import("@shikijs/langs/dockerfile"),
  nginx: () => import("@shikijs/langs/nginx"),
  graphql: () => import("@shikijs/langs/graphql"),
  prisma: () => import("@shikijs/langs/prisma"),
  vue: () => import("@shikijs/langs/vue"),
  svelte: () => import("@shikijs/langs/svelte"),
  diff: () => import("@shikijs/langs/diff"),
  ini: () => import("@shikijs/langs/ini"),
  makefile: () => import("@shikijs/langs/makefile"),
  powershell: () => import("@shikijs/langs/powershell"),
  lua: () => import("@shikijs/langs/lua"),
  dart: () => import("@shikijs/langs/dart"),
  zig: () => import("@shikijs/langs/zig"),
  elixir: () => import("@shikijs/langs/elixir"),
  scala: () => import("@shikijs/langs/scala"),
  hcl: () => import("@shikijs/langs/hcl"),
  proto: () => import("@shikijs/langs/proto"),
  mermaid: () => import("@shikijs/langs/mermaid"),
  latex: () => import("@shikijs/langs/latex"),
  http: () => import("@shikijs/langs/http"),
  csv: () => import("@shikijs/langs/csv"),
  perl: () => import("@shikijs/langs/perl"),
  r: () => import("@shikijs/langs/r"),
  regex: () => import("@shikijs/langs/regex"),
};

let highlighterPromise: Promise<HighlighterCore> | null = null;
let langQueue: Promise<unknown> = Promise.resolve();

function getHighlighter(): Promise<HighlighterCore> {
  highlighterPromise ??= (async () => {
    const [light, dark] = await Promise.all([
      import("@shikijs/themes/github-light"),
      import("@shikijs/themes/github-dark-default"),
    ]);
    return createHighlighterCore({
      themes: [light.default, dark.default],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    });
  })();
  return highlighterPromise;
}

async function ensureLanguage(lang: ShikiLangId): Promise<boolean> {
  const loader = SHIKI_LANG_LOADERS[lang];
  if (!loader) return false;
  const run = langQueue.then(async () => {
    const highlighter = await getHighlighter();
    if (highlighter.getLoadedLanguages().includes(lang)) return true;
    const grammar = await loader();
    await highlighter.loadLanguage(grammar.default);
    return highlighter.getLoadedLanguages().includes(lang);
  });
  langQueue = run.catch(() => undefined);
  return run;
}

function convertTokens(lines: ThemedToken[][]): ShikiToken[][] {
  return lines.map((line) => line.map((token) => {
    const fontStyle = token.fontStyle ?? 0;
    const style = token.htmlStyle ?? {};
    return {
      content: token.content,
      ...(style["--shiki-light"] ? { light: style["--shiki-light"] } : {}),
      ...(style["--shiki-dark"] ? { dark: style["--shiki-dark"] } : {}),
      ...(Boolean(fontStyle & 1) || style["--shiki-light-font-style"] === "italic" ? { italic: true } : {}),
      ...(Boolean(fontStyle & 2) || style["--shiki-light-font-weight"] === "bold" ? { bold: true } : {}),
    };
  }));
}

export async function highlightCodeCore(code: string, lang: string): Promise<ShikiToken[][] | null> {
  const resolved = resolveShikiLang(lang);
  if (!resolved || code.length > 80_000) return null;
  try {
    if (!await ensureLanguage(resolved)) return null;
    const highlighter = await getHighlighter();
    const out = highlighter.codeToTokens(code, {
      lang: resolved,
      themes: { light: "github-light", dark: "github-dark-default" },
      defaultColor: false,
    });
    return convertTokens(out.tokens);
  } catch {
    return null;
  }
}
