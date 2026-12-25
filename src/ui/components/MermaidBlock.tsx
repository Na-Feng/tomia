import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import mermaid from "mermaid";
import { IconCheck, IconClose, IconCopy, IconExpand, IconImage, IconWarning } from "../icons";
import { tokenizeCode } from "../codeHighlight";
import { isMermaidErrorSvg } from "../markdown";
import { useShikiLines } from "../shikiHighlight";
import { Dialog, Tooltip } from "./Overlay";

let lastThemeKey = "";
let renderSeq = 0;
let renderQueue: Promise<void> = Promise.resolve();
const svgCache = new Map<string, string>();

function cachedSvgGet(key: string): string | undefined {
  const hit = svgCache.get(key);
  if (hit === undefined) return undefined;
  svgCache.delete(key);
  svgCache.set(key, hit);
  return hit;
}

function cachedSvgSet(key: string, value: string): void {
  if (svgCache.size >= 100) svgCache.delete(svgCache.keys().next().value!);
  svgCache.set(key, value);
}

function renderMermaidQueued(code: string): Promise<string> {
  let resolveOut!: (svg: string) => void;
  let rejectOut!: (err: unknown) => void;
  const result = new Promise<string>((resolve, reject) => { resolveOut = resolve; rejectOut = reject; });
  renderQueue = renderQueue.then(async () => {
    const id = `tomia-mermaid-${++renderSeq}`;
    try {
      initMermaid();
      const out = await mermaid.render(id, code);
      if (isMermaidErrorSvg(out.svg)) {
        rejectOut(new Error("图表语法有误，请检查 Mermaid 源码"));
        return;
      }
      resolveOut(out.svg);
    } catch (err) {
      rejectOut(err);
    } finally {
      document.getElementById(id)?.remove();
    }
  });
  return result;
}

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function subscribeTheme(callback: () => void): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => undefined;
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", callback);
  return () => {
    observer.disconnect();
    media.removeEventListener("change", callback);
  };
}

function themeSnapshot(): string {
  if (typeof document === "undefined" || typeof window === "undefined") return "server";
  return `${document.documentElement.dataset.theme ?? "system"}|${window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"}`;
}

function initMermaid(): void {
  const themeKey = `${cssVar("--bg")}|${cssVar("--text")}`;
  if (themeKey === lastThemeKey) return;
  lastThemeKey = themeKey;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: "base",
    themeVariables: {
      background: cssVar("--bg"),
      primaryColor: cssVar("--panel"),
      primaryBorderColor: cssVar("--border-strong"),
      primaryTextColor: cssVar("--text"),
      secondaryColor: cssVar("--panel-alt"),
      tertiaryColor: cssVar("--panel-alt"),
      lineColor: cssVar("--muted"),
      textColor: cssVar("--text"),
      mainBkg: cssVar("--panel"),
      nodeBorder: cssVar("--border-strong"),
      clusterBkg: cssVar("--panel-alt"),
      edgeLabelBackground: cssVar("--panel"),
      actorBkg: cssVar("--panel"),
      actorBorder: cssVar("--border-strong"),
      actorTextColor: cssVar("--text"),
      signalColor: cssVar("--text-secondary"),
      signalTextColor: cssVar("--text"),
      labelTextColor: cssVar("--text"),
      loopTextColor: cssVar("--text-secondary"),
      noteBkgColor: cssVar("--panel-alt"),
      noteTextColor: cssVar("--text-secondary"),
      activationBkgColor: cssVar("--panel-alt"),
      sequenceNumberColor: cssVar("--on-solid"),
      pie1: cssVar("--accent"),
      pie2: cssVar("--ok"),
      pie3: cssVar("--warn"),
      pie4: cssVar("--err"),
    },
  });
}

function download(url: string, name: string, revoke = false): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  if (revoke) window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function MermaidBlock({ code, streaming }: { code: string; streaming?: boolean }) {
  const themeKey = useSyncExternalStore(subscribeTheme, themeSnapshot, themeSnapshot);
  const [view, setView] = useState<"chart" | "source">("chart");
  const [zoom, setZoom] = useState(1);
  const [lightboxZoom, setLightboxZoom] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [svg, setSvg] = useState(() => (streaming ? "" : cachedSvgGet(`${themeKey}\0${code}`) ?? ""));
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const seq = useRef(0);
  const shikiSource = useShikiLines(code, "mermaid", Boolean(streaming) || (view === "chart" && !failed));

  useEffect(() => {
    if (streaming) return;
    const key = `${themeKey}\0${code}`;
    const hit = cachedSvgGet(key);
    if (hit) {
      setSvg(hit);
      setFailed(false);
      setError("");
      return;
    }
    const ticket = ++seq.current;
    setFailed(false);
    setError("");
    void renderMermaidQueued(code).then((rendered) => {
      cachedSvgSet(key, rendered);
      if (ticket !== seq.current) return;
      setSvg(rendered);
      setFailed(false);
      setError("");
    }).catch((err: unknown) => {
      if (ticket !== seq.current) return;
      setSvg("");
      setFailed(true);
      setError(err instanceof Error ? err.message : String(err));
    });
    return () => { seq.current++; };
  }, [code, streaming, themeKey]);

  const fallbackSource = useMemo(() => tokenizeCode(code, "mermaid"), [code]);
  const exportSvg = () => {
    if (!svg) return;
    download(URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" })), "diagram.svg", true);
  };
  const exportPng = () => {
    if (!svg) return;
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, img.width * 2);
      canvas.height = Math.max(1, img.height * 2);
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.scale(2, 2);
      ctx.fillStyle = cssVar("--bg") || "white";
      ctx.fillRect(0, 0, img.width, img.height);
      ctx.drawImage(img, 0, 0);
      download(canvas.toDataURL("image/png"), "diagram.png");
      URL.revokeObjectURL(url);
    };
    img.src = url;
  };
  const copy = () => {
    void navigator.clipboard.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };
  const btn = "flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer";

  if (streaming) {
    return (
      <div className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--sidebar)]">
        <div className="flex h-8 items-center border-b border-[var(--border)] px-3 text-xs text-[var(--muted)]">mermaid · 正在接收图表…</div>
        <pre className="overflow-x-auto p-4 text-ui leading-6"><code>{code}</code></pre>
      </div>
    );
  }

  const sourceBody = shikiSource ? shikiSource.map((line, lineIdx) => (
    <span key={lineIdx} className="block">
      {line.length ? line.map((token, tokenIdx) => {
        const style = {
          "--shiki-light": token.light,
          "--shiki-dark": token.dark,
          ...(token.italic ? { fontStyle: "italic" } : {}),
          ...(token.bold ? { fontWeight: 600 } : {}),
        } as CSSProperties;
        return <span key={tokenIdx} className="shiki-tok" style={style}>{token.content}</span>;
      }) : "\u00A0"}
    </span>
  )) : fallbackSource.map((token, i) => token.kind ? <span key={i} style={{ color: `var(--tok-${token.kind})` }}>{token.text}</span> : token.text);

  const controls = (lightbox = false) => (
    <>
      <button type="button" onClick={() => (lightbox ? setLightboxZoom : setZoom)((v) => Math.max(0.5, v - 0.1))} className={btn}>-</button>
      <button type="button" onClick={() => (lightbox ? setLightboxZoom : setZoom)(1)} className="w-11 text-center font-mono text-2xs tabular-nums text-[var(--muted)] cursor-pointer">{Math.round((lightbox ? lightboxZoom : zoom) * 100)}%</button>
      <button type="button" onClick={() => (lightbox ? setLightboxZoom : setZoom)((v) => Math.min(lightbox ? 3 : 2, v + 0.1))} className={btn}>+</button>
      <button type="button" onClick={exportSvg} className={btn}>SVG</button>
      <button type="button" onClick={exportPng} className={btn}>PNG</button>
    </>
  );

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--sidebar)]">
      <div className="flex h-8 items-center justify-between border-b border-[var(--border)] px-3 text-xs text-[var(--muted)]">
        <span className="flex items-center gap-2 font-mono"><IconImage size={12} />mermaid</span>
        <span className="flex items-center gap-1">
          <button type="button" onClick={() => setView("chart")} className={`${btn} ${view === "chart" ? "bg-[var(--panel-alt)] text-[var(--text)]" : ""}`}>图表</button>
          <button type="button" onClick={() => setView("source")} className={`${btn} ${view === "source" ? "bg-[var(--panel-alt)] text-[var(--text)]" : ""}`}>源码</button>
          {controls()}
          <Tooltip content="全屏查看"><button type="button" onClick={() => setFullscreen(true)} className={btn}><IconExpand size={12} />全屏</button></Tooltip>
          <Tooltip content={copied ? "已复制" : "复制源码"}><button type="button" onClick={copy} className={btn}><span className="relative flex"><IconCopy size={12} className={copied ? "opacity-0" : "opacity-100"} /><IconCheck size={12} className={`absolute inset-0 ${copied ? "opacity-100" : "opacity-0"}`} /></span>复制</button></Tooltip>
        </span>
      </div>
      {failed ? <div className="flex items-center gap-2 border-b border-[var(--border)] bg-[var(--warn-soft)] px-3 py-2 text-xs text-[var(--warn)]"><IconWarning size={14} /><span className="min-w-0 truncate">Mermaid 语法解析失败，已降级展示源码{error ? `：${error.split("\n")[0]}` : ""}</span></div> : null}
      {view === "chart" && !failed ? (
        <div className="overflow-auto p-4">
          <div style={{ transform: `scale(${zoom})`, transformOrigin: "top center" }} dangerouslySetInnerHTML={{ __html: svg }} />
        </div>
      ) : (
        <pre className="overflow-x-auto p-4 text-ui leading-6"><code>{sourceBody}</code></pre>
      )}
      <Dialog open={fullscreen} onClose={() => setFullscreen(false)} label="Mermaid 全屏预览" size="auto" overlayClassName="bg-black/55" className="flex h-full w-full flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--bg)]">
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-[var(--border)] bg-[var(--panel)] px-4 text-xs text-[var(--muted)]">
          <span className="font-mono">mermaid · 全屏</span>
          <span className="flex items-center gap-1">
            {controls(true)}
            <button type="button" onClick={() => setFullscreen(false)} className={btn}><IconClose size={12} />关闭</button>
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-8">
          <div
            className="mermaid-fullscreen mx-auto w-full rounded-xl border border-[var(--border)] bg-[var(--panel)] p-6"
            style={{ width: `${Math.round(lightboxZoom * 100)}%` }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      </Dialog>
    </div>
  );
}
