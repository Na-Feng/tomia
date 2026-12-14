import { useState } from "react";
import katex from "katex";
import "katex/dist/katex.min.css";
import { IconCheck, IconCopy } from "../icons";
import { Tooltip } from "./Overlay";

export function MathBlock({ tex }: { tex: string }) {
  const [copied, setCopied] = useState(false);
  const html = katex.renderToString(tex, { displayMode: true, throwOnError: false, strict: "ignore" });
  const copy = () => {
    void navigator.clipboard.writeText(tex);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };
  return (
    <div className="group relative rounded-xl border border-[var(--border)]/60 bg-[var(--panel-alt)]/30 px-4 py-3">
      <Tooltip content={copied ? "已复制" : "复制公式"}>
        <button type="button" onClick={copy} className="absolute right-2 top-2 z-10 flex h-6 w-6 items-center justify-center rounded-md text-[var(--muted)] opacity-0 transition-opacity hover:bg-[var(--hover)] hover:text-[var(--text)] focus:opacity-100 group-hover:opacity-100 cursor-pointer">
          {copied ? <IconCheck size={12} className="text-[var(--ok)]" /> : <IconCopy size={12} />}
        </button>
      </Tooltip>
      <div className="overflow-x-auto py-1 text-center" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}

export function InlineMath({ tex }: { tex: string }) {
  const html = katex.renderToString(tex, { displayMode: false, throwOnError: false, strict: "ignore" });
  return <span className="px-0.5" dangerouslySetInnerHTML={{ __html: html }} />;
}
