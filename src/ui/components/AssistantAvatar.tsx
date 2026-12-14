import type { AssistantAvatar as AssistantAvatarSpec, AssistantTone } from "../../types";
import { artifactRawUrl } from "../api";
import { presetAvatar } from "../mascotAssets";

export const TONE_HUE: Record<AssistantTone, string> = {
  blue: "var(--link)",
  green: "var(--ok)",
  amber: "var(--warn)",
  rose: "var(--err)",
  violet: "var(--role-reviewer)",
  slate: "var(--muted)",
};
const TONE_BG = Object.fromEntries(Object.entries(TONE_HUE).map(([tone, hue]) => [tone, `color-mix(in srgb, ${hue} 24%, var(--panel))`])) as Record<AssistantTone, string>;

export function AssistantAvatar({ avatar, name, size = 28, ring }: {
  avatar: AssistantAvatarSpec;
  name: string;
  size?: number;
  ring?: "running" | "waiting" | "error" | "done" | "idle";
}) {
  const ringClass = ring === "running" ? "ring-2 ring-[var(--accent)]"
    : ring === "waiting" ? "ring-2 ring-[var(--warn)]"
    : ring === "error" ? "ring-2 ring-[var(--err)]"
    : ring === "done" ? "ring-2 ring-[var(--ok)]"
    : "ring-1 ring-[var(--border)]";
  const style = { width: size, height: size, borderRadius: Math.round(size * 0.34) };
  if (avatar.kind === "image") {
    return <img src={artifactRawUrl(avatar.artifact_uri)} alt={name} style={style} className={`shrink-0 object-cover ${ringClass}`} />;
  }
  if (avatar.kind === "preset") {
    const url = presetAvatar(avatar.key);
    if (url) return <img src={url} alt={name} style={style} className={`shrink-0 object-cover ${ringClass}`} />;
  }
  const text = avatar.kind === "emoji" ? avatar.value : (name.trim().slice(0, 1).toUpperCase() || "?");
  const bg = avatar.kind === "emoji" ? TONE_BG[avatar.tone] : TONE_BG.slate;
  return (
    <span
      style={{ ...style, background: bg, fontSize: Math.round(size * 0.46) }}
      className={`flex shrink-0 items-center justify-center font-medium text-[var(--text)] ${ringClass}`}
    >
      {text}
    </span>
  );
}
