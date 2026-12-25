/// <reference types="vite/client" />
import { createContext, createElement, forwardRef, useContext, type ForwardRefExoticComponent, type RefAttributes, type SVGProps } from "react";
import type { BrandSlug } from "../brands";
import brandSpriteUrl from "./assets/brand-sprite.svg?url";

export type IconWeight = "regular" | "fill";
export const ICON_SIZE = { xs: 12, sm: 14, md: 16, lg: 20 } as const;
export type IconSize = (typeof ICON_SIZE)[keyof typeof ICON_SIZE];
export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "ref"> {
  size?: IconSize;
  weight?: IconWeight;
  mirrored?: boolean;
}
export type Icon = ForwardRefExoticComponent<IconProps & RefAttributes<SVGSVGElement>>;
export const IconContext = createContext<{ weight: IconWeight }>({ weight: "regular" });

// 自绘线性图标：16 栅格，圆头 1.5 描边，形状取 0.25 对齐以保证像素清晰。
function stroke(body: string, cls?: string): string {
  return cls ? `<path class="${cls}" pathLength="1" d="${body}"/>` : `<path d="${body}"/>`;
}

function icon(regular: string, fill?: string, motionClass?: string): Icon {
  const paths: Record<IconWeight, string> = { regular, fill: fill ?? regular };
  const component = forwardRef<SVGSVGElement, IconProps>(({ size = 16, weight, mirrored = false, className = "", style, ...rest }, ref) => {
    const context = useContext(IconContext);
    const mergedClass = motionClass ? `${motionClass} ${className}`.trim() : className || undefined;
    return createElement("svg", {
      ref, width: size, height: size, viewBox: "0 0 16 16", fill: "currentColor", "aria-hidden": true, focusable: false,
      className: mergedClass,
      style: mirrored ? { transform: "scale(-1, 1)", ...style } : style,
      ...rest,
      dangerouslySetInnerHTML: {
        __html: `<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${paths[weight ?? context.weight]}</g>`,
      },
    });
  });
  component.displayName = "Icon";
  return component;
}

function brandIcon(name: string, slug: BrandSlug): Icon {
  const component = forwardRef<SVGSVGElement, IconProps>(({ size = 16, weight: _weight, mirrored = false, className = "", style, ...rest }, ref) => createElement("svg", {
    ref, width: size, height: size, viewBox: "0 0 24 24", "aria-hidden": true, focusable: false,
    className: `icon-mi-pop ${className}`.trim(),
    style: mirrored ? { transform: "scale(-1, 1)", ...style } : style,
    ...rest,
  }, createElement("use", { href: `${brandSpriteUrl}#brand-${slug}` })));
  component.displayName = name;
  return component;
}

// ── 导航与窗口 ──
export const IconAdd = icon(stroke("M8 3v10M3 8h10"), undefined, "icon-mi-rotate90");
export const IconNewThread = icon(
  stroke("M8 2.25a5.75 5.75 0 1 0 5.12 8.36l2.13 1.06-.74-2.2A5.75 5.75 0 0 0 8 2.25z")
  + `<g class="svg-plus">` + stroke("M8 5.75v4.5M5.75 8h4.5") + `</g>`,
  undefined,
  "svg-anim",
);
export const IconClose = icon(stroke("M4 4l8 8M12 4l-8 8"), undefined, "icon-mi-rotate90");
export const IconMore = icon(
  `<circle class="svg-dot svg-d1" cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none"/>`
  + `<circle class="svg-dot svg-d2" cx="8" cy="8" r="1.1" fill="currentColor" stroke="none"/>`
  + `<circle class="svg-dot svg-d3" cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none"/>`,
  undefined,
  "svg-anim",
);
export const IconArrowLeft = icon(stroke("M12.5 8h-9M7 3.5 2.5 8 7 12.5"), undefined, "icon-mi-left");
export const IconSend = icon(stroke("M8 13V3.5M3.5 8 8 3.5 12.5 8", "svg-draw"), undefined, "svg-anim icon-mi-up");
export const IconArrowDown = icon(stroke("M8 3v9.5M3.5 8 8 12.5 12.5 8"), undefined, "icon-mi-down");
export const IconParentDir = icon(stroke("M3.5 12.5 12.5 3.5M5 3.5h7.5V11"), undefined, "icon-mi-diag-up");
export const IconChevronRight = icon(stroke("M6 3.5 10.5 8 6 12.5"), undefined, "icon-mi-right");
export const IconChevronDown = icon(stroke("M3.5 6 8 10.5 12.5 6"), undefined, "icon-mi-down-sm");
export const IconSectionOpen = icon(stroke("M3 4.5h10") + stroke("M5.75 7.75l2.5 2.5 2.5-2.5", "svg-shift-down"), undefined, "svg-anim");
export const IconSectionClosed = icon(stroke("M3 4.5h10") + stroke("M5.75 11.25l2.5-2.5 2.5 2.5", "svg-shift-up"), undefined, "svg-anim");
export const IconSidebarLeft = icon(
  `<rect x="2.25" y="3.25" width="11.5" height="9.5" rx="2"/>`
  + `<path class="svg-divider-left" d="M6.5 3.25v9.5"/>`,
  undefined,
  "svg-anim",
);
export const IconExpand = icon(stroke("M9.75 2.75h3.5v3.5M12.9 3.1 9.25 6.75M6.25 13.25h-3.5v-3.5M3.1 12.9l3.65-3.65"), undefined, "icon-mi-expand");
export const IconCollapse = icon(stroke("M12.5 2.75h-3.5v3.5M9.35 2.9l3.65 3.65M3.5 13.25h3.5v-3.5M6.65 13.1 3 9.45"), undefined, "icon-mi-collapse");
export const IconPanelClose = icon(
  `<rect x="2.25" y="3.25" width="11.5" height="9.5" rx="2"/>`
  + `<path class="svg-divider-right" d="M9.5 3.25v9.5"/>`
  + stroke("M6.75 6l-2 2 2 2", "svg-shift-left"),
  undefined,
  "svg-anim",
);

// ── 状态与反馈 ──
export const IconCheck = icon(stroke("M3 8.25 6.5 11.75 13 4.5", "svg-draw"), undefined, "svg-anim");
export const IconDone = icon(`<circle cx="8" cy="8" r="5.75"/>` + stroke("M5.25 8.25 7.1 10.1 10.8 6.2", "svg-draw"), undefined, "svg-anim");
export const IconFailed = icon(`<circle cx="8" cy="8" r="5.75"/>` + stroke("M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5", "svg-draw"), undefined, "svg-anim");
export const IconWarning = icon(
  stroke("M8 2.75 14 13.25H2z")
  + `<g class="svg-bang">` + stroke("M8 6.25v3.25") + `<circle cx="8" cy="11.35" r="0.8" fill="currentColor" stroke="none"/></g>`,
  undefined,
  "svg-anim",
);
export const IconInfo = icon(
  `<circle cx="8" cy="8" r="5.75"/>`
  + `<g class="svg-shift-up">` + stroke("M8 7.5v3.5") + `<circle cx="8" cy="5.2" r="0.85" fill="currentColor" stroke="none"/></g>`,
  undefined,
  "svg-anim",
);
export const IconSpinner = icon(`<circle cx="8" cy="8" r="5.75" opacity="0.2"/>` + stroke("M8 2.25A5.75 5.75 0 0 1 13.75 8"));
export const IconStepPending = icon(`<circle class="svg-ring-spin" cx="8" cy="8" r="5.5" stroke-dasharray="1 2.879"/>`, undefined, "svg-anim");
export const IconRefresh = icon(stroke("M13 8a5 5 0 1 1-1.46-3.54") + stroke("M13.25 2.5v3.25H10"), undefined, "icon-mi-refresh");
export const IconDownload = icon(
  stroke("M8 2.5v7.5M5 7.25 8 10.25l3-3", "svg-dl-arrow")
  + stroke("M2.75 11.75v1a1.25 1.25 0 0 0 1.25 1.25h8a1.25 1.25 0 0 0 1.25-1.25v-1"),
  undefined,
  "svg-anim",
);
export const IconRetry = icon(stroke("M2.75 8a5.25 5.25 0 1 0 1.54-3.71") + stroke("M2.5 2.75v3.5h3.5"), undefined, "icon-mi-refresh");
export const IconSkip = icon(`<circle cx="8" cy="8" r="5.75"/>` + stroke("M6 5.5 9.5 8 6 10.5", "svg-shift-right") + stroke("M10.25 5.5v5"), undefined, "svg-anim");

// ── 工具与操作 ──
export const IconSearch = icon(
  `<circle class="svg-lens" cx="7" cy="7" r="4.5"/>`
  + stroke("M10.3 10.3 13.5 13.5", "svg-handle"),
  undefined,
  "svg-anim",
);
export const IconCopy = icon(
  `<rect class="svg-copy-front" x="5.25" y="5.25" width="8" height="8" rx="1.75"/>`
  + stroke("M10.75 3.75v-.5A1.75 1.75 0 0 0 9 1.5H4.5a1.75 1.75 0 0 0-1.75 1.75V8c0 .97.78 1.75 1.75 1.75h.5", "svg-copy-back"),
  undefined,
  "svg-anim",
);
export const IconTrash = icon(
  stroke("M2.75 4h10.5M6 4V2.75h4V4", "svg-trash-lid")
  + stroke("M4.25 4l.6 8.1a1.25 1.25 0 0 0 1.25 1.15h3.8a1.25 1.25 0 0 0 1.25-1.15L11.75 4")
  + stroke("M6.75 6.75v3.75M9.25 6.75v3.75"),
  undefined,
  "svg-anim",
);
export const IconEdit = icon(
  `<g class="svg-pen">` + stroke("M11.25 2.75l2 2-7.6 7.6-2.65.65.65-2.65zM9.75 4.25l2 2") + `</g>`,
  undefined,
  "svg-anim",
);
export const IconPin = icon(stroke("M9.5 2.25 13.75 6.5 11 7.5l-2.75 2.75 1.25 2.5-6.25-6.25 2.5 1.25L8.5 5zM5 11l-2.75 2.75"), undefined, "icon-mi-pin");
export const IconStar = icon(stroke("M8 2 9.85 5.75l4.15.6-3 2.9.7 4.15L8 11.45 4.3 13.4l.7-4.15-3-2.9 4.15-.6z"), `<path fill="currentColor" stroke="none" d="M8 2 9.85 5.75l4.15.6-3 2.9.7 4.15L8 11.45 4.3 13.4l.7-4.15-3-2.9 4.15-.6z"/>`, "icon-mi-pop-spin");
export const IconArchive = icon(
  stroke("M1.75 2.75h12.5v2.5H1.75z", "svg-archive-lid")
  + stroke("M2.25 5.25h11.5v7.25a1.25 1.25 0 0 1-1.25 1.25H3.5a1.25 1.25 0 0 1-1.25-1.25zM6.5 8h3"),
  undefined,
  "svg-anim",
);
export const IconShow = icon(
  stroke("M1.5 8S4 3.75 8 3.75 14.5 8 14.5 8 12 12.25 8 12.25 1.5 8 1.5 8z")
  + `<circle class="svg-pupil" cx="8" cy="8" r="2.1"/>`,
  undefined,
  "svg-anim",
);
export const IconHide = icon(
  stroke("M6.2 4.15A6.6 6.6 0 0 1 8 3.75c4 0 6.5 4.25 6.5 4.25a12 12 0 0 1-2.4 2.75M9.8 11.85a6.6 6.6 0 0 1-1.8.4c-4 0-6.5-4.25-6.5-4.25A12 12 0 0 1 3.9 5.3")
  + stroke("M6.6 6.6a2 2 0 0 0 2.8 2.8")
  + stroke("M2 2l12 12", "svg-draw"),
  undefined,
  "svg-anim",
);
export const IconImage = icon(
  `<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/>`
  + stroke("M1.75 10.75 5.25 7.5 8 10l2.25-2 4 3.5", "svg-draw")
  + `<circle class="svg-sun-dot" cx="5.6" cy="5.9" r="1"/>`,
  undefined,
  "svg-anim",
);
export const IconImageOff = icon(`<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/>` + stroke("M1.75 10.75 5.25 7.5 8 10l2.25-2 4 3.5") + stroke("M2 2l12 12", "svg-draw"), undefined, "svg-anim");
export const IconMention = icon(`<circle cx="8" cy="8" r="2.75"/>` + stroke("M10.75 8v.9a1.6 1.6 0 0 0 3.2 0V8a5.95 5.95 0 1 0-2.36 4.75", "svg-draw"), undefined, "svg-anim");

// ── 文件与代码 ──
export const IconFolder = icon(
  stroke("M1.75 4.75a1.5 1.5 0 0 1 1.5-1.5h2.6l1.5 1.5h5.4a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5z", "svg-folder-flap"),
  undefined,
  "svg-anim",
);
export const IconFile = icon(
  stroke("M3.25 3.25a1.5 1.5 0 0 1 1.5-1.5h4.5l3.75 3.75v7.25a1.5 1.5 0 0 1-1.5 1.5h-6.75a1.5 1.5 0 0 1-1.5-1.5z")
  + stroke("M9.25 1.75V5.5h3.75", "svg-fold"),
  undefined,
  "svg-anim",
);
export const IconDiff = icon(
  `<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/>`
  + stroke("M4.25 8h3M5.75 6.5v3", "svg-draw")
  + stroke("M10 6.5h1.75M10 9.5h1.75", "svg-shift-right"),
  undefined,
  "svg-anim",
);
export const IconBranch = icon(
  `<circle class="svg-dot svg-d1" cx="4.25" cy="3.5" r="1.75"/>`
  + `<circle class="svg-dot svg-d2" cx="4.25" cy="12.5" r="1.75"/>`
  + `<circle class="svg-dot svg-d3" cx="11.75" cy="5" r="1.75"/>`
  + stroke("M4.25 5.25v5.5")
  + stroke("M11.75 6.75c0 3-3 2.75-5.25 4", "svg-draw"),
  undefined,
  "svg-anim",
);
export const IconHistory = icon(
  `<circle cx="8" cy="8" r="5.5"/>`
  + `<path class="svg-hand" d="M8 4.75V8l2.25 1.5"/>`,
  undefined,
  "svg-anim",
);
export const IconSplitView = icon(
  `<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/>`
  + `<path class="svg-draw" pathLength="1" d="M8 2.75v10.5"/>`,
  undefined,
  "svg-anim",
);
export const IconUndo = icon(stroke("M3.25 6.5h6.5a3.25 3.25 0 1 1 0 6.5H6.5M5.75 4 3 6.5 5.75 9", "svg-draw"), undefined, "svg-anim");
export const IconMerge = icon(
  `<circle class="svg-dot svg-d1" cx="4" cy="3.25" r="1.75"/>`
  + `<circle class="svg-dot svg-d2" cx="4" cy="12.75" r="1.75"/>`
  + `<circle class="svg-dot svg-d3" cx="12" cy="8" r="1.75"/>`
  + stroke("M4 5v6")
  + stroke("M9 5.6C8 8 6.25 8.5 4.25 8.4", "svg-draw"),
  undefined,
  "svg-anim",
);
export const IconTerminal = icon(
  stroke("M2.75 4.25 6 8l-3.25 3.75", "svg-shift-right")
  + stroke("M8.25 12h5", "svg-blink"),
  undefined,
  "svg-anim",
);
export const IconGlobe = icon(
  `<circle cx="8" cy="8" r="5.75"/>`
  + `<g class="svg-meridian">` + stroke("M2.4 8h11.2M8 2.25c1.6 1.6 2.4 3.5 2.4 5.75S9.6 12.15 8 13.75C6.4 12.15 5.6 10.25 5.6 8S6.4 3.85 8 2.25z") + `</g>`,
  undefined,
  "svg-anim",
);
export const IconTools = icon(
  `<g class="svg-wrench">` + stroke("M9.75 2.25a3.5 3.5 0 1 0-3.9 5.5L2.25 11.35a1.3 1.3 0 1 0 1.85 1.85l3.6-3.6a3.5 3.5 0 0 0 5.5-3.9l-2.1 2.1-1.85-.5-.5-1.85z") + `</g>`,
  undefined,
  "svg-anim",
);
export const IconWorkflow = icon(
  `<rect class="svg-dot svg-d1" x="1.75" y="1.75" width="4.5" height="4.5" rx="1.25"/>`
  + `<rect class="svg-dot svg-d2" x="9.75" y="1.75" width="4.5" height="4.5" rx="1.25"/>`
  + `<rect class="svg-dot svg-d3" x="1.75" y="9.75" width="4.5" height="4.5" rx="1.25"/>`
  + stroke("M6.25 4h3.5M4 6.25v3.5M9.75 11.75H12V6.25", "svg-draw"),
  undefined,
  "svg-anim",
);

// ── 引擎与模式 ──
export const IconSun = icon(
  `<circle cx="8" cy="8" r="3"/>`
  + `<g class="svg-rays">` + stroke("M8 1.5v1.75M8 12.75v1.75M1.5 8h1.75M12.75 8h1.75M3.4 3.4l1.25 1.25M11.35 11.35l1.25 1.25M3.4 12.6l1.25-1.25M11.35 4.65l1.25-1.25") + `</g>`,
  undefined,
  "svg-anim",
);
export const IconMoon = icon(stroke("M13.25 9.75A5.75 5.75 0 0 1 6.25 2.75a5.75 5.75 0 1 0 7 7z"), undefined, "icon-mi-tilt-strong");
export const IconDesktop = icon(
  `<rect class="svg-shift-up" x="1.75" y="2.75" width="12.5" height="8.25" rx="1.5"/>`
  + stroke("M5.25 13.75h5.5M8 11v2.75"),
  undefined,
  "svg-anim",
);
export const IconSettings = icon(
  stroke("M2.5 4.75h2.75M8.25 4.75h5.25M2.5 8h5.75M11.25 8h2.25M2.5 11.25h3.75M9.25 11.25h4.25")
  + `<circle class="svg-knob-1" cx="6.85" cy="4.75" r="1.6"/>`
  + `<circle class="svg-knob-2" cx="9.85" cy="8" r="1.6"/>`
  + `<circle class="svg-knob-3" cx="7.85" cy="11.25" r="1.6"/>`,
  undefined,
  "svg-anim",
);
export const IconShieldCheck = icon(
  stroke("M8 1.75 13.25 3.75v4.1c0 3.2-2.1 5.6-5.25 6.9-3.15-1.3-5.25-3.7-5.25-6.9v-4.1z")
  + stroke("M5.6 7.9l1.7 1.7 3.15-3.3", "svg-draw"),
  undefined,
  "svg-anim",
);
export const IconShieldAsk = icon(
  stroke("M8 1.75 13.25 3.75v4.1c0 3.2-2.1 5.6-5.25 6.9-3.15-1.3-5.25-3.7-5.25-6.9v-4.1z")
  + `<g class="svg-bang">` + stroke("M6.6 6.4a1.45 1.45 0 1 1 1.95 1.35c-.35.14-.55.4-.55.78v.27") + `<circle cx="8" cy="10.9" r="0.8" fill="currentColor" stroke="none"/></g>`,
  undefined,
  "svg-anim",
);
export const IconShieldLock = icon(
  stroke("M8 1.75 13.25 3.75v4.1c0 3.2-2.1 5.6-5.25 6.9-3.15-1.3-5.25-3.7-5.25-6.9v-4.1z")
  + `<rect x="6" y="7.25" width="4" height="3.25" rx="0.9"/>`
  + stroke("M6.9 7.25V6.4a1.1 1.1 0 0 1 2.2 0v.85", "svg-shackle"),
  undefined,
  "svg-anim",
);
export const IconModeCode = icon(
  `<rect x="1.75" y="2.5" width="12.5" height="11" rx="2.25"/>`
  + stroke("M5.75 6.25 8 8.25l-2.25 2", "svg-shift-right")
  + stroke("M9.5 10.25h2.25", "svg-blink"),
  undefined,
  "svg-anim",
);
export const IconFusion = icon(
  `<rect class="svg-copy-back" x="1.75" y="4.75" width="8" height="6.5" rx="2"/>`
  + `<rect class="svg-copy-front" x="6.25" y="3.75" width="8" height="6.5" rx="2"/>`
  + stroke("M9 10.5v2.25h3.5", "svg-draw"),
  undefined,
  "svg-anim",
);
export const IconCollab = icon(
  `<g class="svg-person-front"><circle cx="5.5" cy="5" r="2.25"/>` + stroke("M1.75 13.25c0-2.2 1.7-3.5 3.75-3.5s3.75 1.3 3.75 3.5") + `</g>`
  + `<g class="svg-person-back"><circle cx="11.25" cy="3.75" r="1.5"/>` + stroke("M11.75 7.5c1.5.2 2.5 1.2 2.5 2.75") + `</g>`,
  undefined,
  "svg-anim",
);
export const IconThinking = icon(
  `<g class="svg-rays">` + stroke("M8 1.75V4M8 12v2.25M1.75 8H4M12 8h2.25M3.6 3.6l1.6 1.6M10.8 10.8l1.6 1.6M3.6 12.4l1.6-1.6M10.8 5.2l1.6-1.6") + `</g>`,
  undefined,
  "svg-anim",
);
export const IconTrace = icon(
  stroke("M4 3.5v9")
  + stroke("M7.5 3.5h6M7.5 8h4M7.5 12.5h5.5", "svg-draw")
  + `<circle class="svg-dot svg-d1" cx="4" cy="3.5" r="1.35" fill="currentColor" stroke="none"/>`
  + `<circle class="svg-dot svg-d2" cx="4" cy="8" r="1.35" fill="currentColor" stroke="none"/>`
  + `<circle class="svg-dot svg-d3" cx="4" cy="12.5" r="1.35" fill="currentColor" stroke="none"/>`,
  undefined,
  "svg-anim",
);
export const IconSteer = icon(stroke("M2.75 12.75h4.1c1.7 0 2.8-.9 3.3-2.5l1.9-5.7M9.7 3.6 12.3 2.6l-.7 2.8", "svg-draw"), undefined, "svg-anim");
export const IconQueue = icon(
  stroke("M2.5 4h8.5M2.5 7.25h8.5M2.5 10.5h4.8")
  + `<g class="svg-plus-small">` + stroke("M11.5 9.5v4M9.5 11.5h4") + `</g>`,
  undefined,
  "svg-anim",
);
export const IconStop = icon(`<rect class="svg-dot svg-d1" x="3.25" y="3.25" width="9.5" height="9.5" rx="2.5"/>`, `<rect class="svg-dot svg-d1" fill="currentColor" stroke="none" x="3" y="3" width="10" height="10" rx="2.5"/>`, "svg-anim");
export const IconPause = icon(
  `<rect class="svg-shift-left" x="3.75" y="2.75" width="3" height="10.5" rx="1.2"/><rect class="svg-shift-right" x="9.25" y="2.75" width="3" height="10.5" rx="1.2"/>`,
  `<rect class="svg-shift-left" fill="currentColor" stroke="none" x="3.5" y="2.5" width="3.25" height="11" rx="1.25"/><rect class="svg-shift-right" fill="currentColor" stroke="none" x="9.25" y="2.5" width="3.25" height="11" rx="1.25"/>`,
  "svg-anim",
);
export const IconPlay = icon(stroke("M5 3.25 12.75 8 5 12.75Z", "svg-shift-right"), `<path class="svg-shift-right" fill="currentColor" stroke="none" d="M4.75 3.55a1 1 0 0 1 1.52-.85l7.2 4.45a1 1 0 0 1 0 1.7l-7.2 4.45a1 1 0 0 1-1.52-.85Z"/>`, "svg-anim");
export const IconChat = icon(
  stroke("M2.25 4.5A2.25 2.25 0 0 1 4.5 2.25h7A2.25 2.25 0 0 1 13.75 4.5v4a2.25 2.25 0 0 1-2.25 2.25H6.5l-3.5 2.75v-2.75h-.75")
  + stroke("M5.25 6.5h5.5", "svg-draw"),
  undefined,
  "svg-anim",
);
export const IconOutline = icon(
  stroke("M5.75 4h7.75M5.75 8h7.75M5.75 12h7.75", "svg-draw")
  + `<circle class="svg-dot svg-d1" cx="3" cy="4" r="0.9" fill="currentColor" stroke="none"/>`
  + `<circle class="svg-dot svg-d2" cx="3" cy="8" r="0.9" fill="currentColor" stroke="none"/>`
  + `<circle class="svg-dot svg-d3" cx="3" cy="12" r="0.9" fill="currentColor" stroke="none"/>`,
  undefined,
  "svg-anim",
);
export const IconPlug = icon(
  stroke("M6 1.75v3.5M10 1.75v3.5", "svg-prongs")
  + stroke("M4.25 5.25h7.5v1.75a3.75 3.75 0 0 1-7.5 0zM8 10.75v3.5"),
  undefined,
  "svg-anim",
);
export const IconMagpie = icon(
  stroke("M5.5 10.25C7.25 12 10.25 11.75 11.65 9.5C12.5 8.15 12.5 6.1 11.75 4.65C11.05 3.35 9.35 3.2 8.45 4.35L7.1 6.15")
  + stroke("M12.15 5.15 14.1 5.65 12.25 6.45")
  + `<circle cx="10.35" cy="5.35" r="0.65" fill="currentColor" stroke="none"/>`
  + stroke("M5.5 10.25 2 13.25", "svg-magpie-tail")
  + stroke("M8.25 7.5C6.5 5.85 4.35 4.5 2.4 4.1C3.35 6.5 5.1 8.45 7.6 9.15", "svg-magpie-wing"),
  undefined,
  "svg-anim",
);
export const IconShortcut = icon(stroke("M6.25 6.25a1.75 1.75 0 1 0-2 2.7h7.5a1.75 1.75 0 1 0-2-2.7M6.25 9.75a1.75 1.75 0 1 1-2-2.7h7.5a1.75 1.75 0 1 1 2 2.7", "svg-draw"), undefined, "svg-anim");
export const IconBell = icon(
  stroke("M4 7a4 4 0 0 1 8 0c0 2.4.75 3.6 1.5 4.25H2.5C3.25 10.6 4 9.4 4 7z", "svg-bell-body")
  + stroke("M6.5 13a1.65 1.65 0 0 0 3 0", "svg-bell-clapper"),
  undefined,
  "svg-anim",
);
export const IconVolume = icon(
  stroke("M2.25 6.25h2.25l3-2.5v8.5l-3-2.5H2.25z")
  + stroke("M10.25 5.5a3.5 3.5 0 0 1 0 5", "svg-wave-1")
  + stroke("M12.25 3.75a6 6 0 0 1 0 8.5", "svg-wave-2"),
  undefined,
  "svg-anim",
);

export const BRAND_ICONS: Record<BrandSlug, Icon> = {
  claudecode: brandIcon("BrandClaudeCode", "claudecode"),
  codex: brandIcon("BrandCodex", "codex"),
  pi: brandIcon("BrandPi", "pi"),
  magpie: brandIcon("BrandMagpie", "magpie"),
  antigravity: brandIcon("BrandAntigravity", "antigravity"),
  anthropic: brandIcon("BrandAnthropic", "anthropic"),
  claude: brandIcon("BrandClaude", "claude"),
  openai: brandIcon("BrandOpenAI", "openai"),
  gemini: brandIcon("BrandGemini", "gemini"),
  google: brandIcon("BrandGoogle", "google"),
  deepseek: brandIcon("BrandDeepSeek", "deepseek"),
  zhipu: brandIcon("BrandZhipu", "zhipu"),
  qwen: brandIcon("BrandQwen", "qwen"),
  kimi: brandIcon("BrandKimi", "kimi"),
  doubao: brandIcon("BrandDoubao", "doubao"),
  volcengine: brandIcon("BrandVolcengine", "volcengine"),
  hunyuan: brandIcon("BrandHunyuan", "hunyuan"),
  wenxin: brandIcon("BrandWenxin", "wenxin"),
  minimax: brandIcon("BrandMiniMax", "minimax"),
  mistral: brandIcon("BrandMistral", "mistral"),
  meta: brandIcon("BrandMeta", "meta"),
  xai: brandIcon("BrandXAI", "xai"),
  ollama: brandIcon("BrandOllama", "ollama"),
  openrouter: brandIcon("BrandOpenRouter", "openrouter"),
  azureai: brandIcon("BrandAzureAI", "azureai"),
  bedrock: brandIcon("BrandBedrock", "bedrock"),
  cohere: brandIcon("BrandCohere", "cohere"),
  groq: brandIcon("BrandGroq", "groq"),
  together: brandIcon("BrandTogether", "together"),
  devin: brandIcon("BrandDevin", "devin"),
  qoder: brandIcon("BrandQoder", "qoder"),
  trae: brandIcon("BrandTrae", "trae"),
  workbuddy: brandIcon("BrandWorkbuddy", "workbuddy"),
  cline: brandIcon("BrandCline", "cline"),
  opencode: brandIcon("BrandOpenCode", "opencode"),
};

export function iconForBrand(slug: BrandSlug): Icon {
  return BRAND_ICONS[slug];
}
