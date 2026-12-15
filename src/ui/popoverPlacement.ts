export type PopoverSide = "top" | "bottom";
export type PopoverAlign = "start" | "end" | "center";

export interface PopoverPlacementInput {
  anchor: { left: number; right: number; top: number; bottom: number; width: number };
  panel: { width: number; height: number };
  viewport: { width: number; height: number };
  side: PopoverSide;
  align: PopoverAlign;
  offset: number;
  matchWidth?: boolean;
}

export interface PopoverPlacement {
  top: number;
  left: number;
  width?: number;
  side: PopoverSide;
  maxHeight: number;
}

export function resolvePopoverPlacement(input: PopoverPlacementInput): PopoverPlacement {
  const { anchor, panel, viewport, side, align, offset } = input;
  const width = input.matchWidth ? anchor.width : panel.width;
  const topSpace = anchor.top - offset - 8;
  const bottomSpace = viewport.height - anchor.bottom - offset - 8;
  const fitsTop = panel.height <= topSpace;
  const fitsBottom = panel.height <= bottomSpace;
  let finalSide = side;
  if (side === "top" && !fitsTop && (fitsBottom || bottomSpace > topSpace)) finalSide = "bottom";
  if (side === "bottom" && !fitsBottom && (fitsTop || topSpace > bottomSpace)) finalSide = "top";

  const sideSpace = finalSide === "top" ? topSpace : bottomSpace;
  const maxHeight = Math.max(0, Math.min(Math.floor(sideSpace), viewport.height - 16));
  const effectiveHeight = Math.min(panel.height, maxHeight);
  const rawTop = finalSide === "top" ? anchor.top - offset - effectiveHeight : anchor.bottom + offset;
  const maxTop = Math.max(8, viewport.height - effectiveHeight - 8);
  const top = Math.max(8, Math.min(rawTop, maxTop));

  const rawLeft = align === "start" ? anchor.left : align === "end" ? anchor.right - width : anchor.left + anchor.width / 2 - width / 2;
  const maxLeft = Math.max(8, viewport.width - width - 8);
  const left = Math.max(8, Math.min(rawLeft, maxLeft));
  return { top, left, ...(input.matchWidth ? { width } : {}), side: finalSide, maxHeight };
}
