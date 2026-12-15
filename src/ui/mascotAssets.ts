import type { ASSISTANT_PRESET_AVATARS } from "../assistant-schemas";

type AvatarKey = typeof ASSISTANT_PRESET_AVATARS[number];
export type IllustrationKey = AvatarKey | "hero-idle" | "hero-typing" | "scene-team" | "scene-pipeline" | "scene-update";

export const avatarLabels = {
  "role-analyst": "需求确认", "role-executor": "执行", "role-reviewer": "审查", "role-deliverer": "交付",
  "state-thinking": "思考", "state-coding": "编码", "state-done": "完成", "state-alert": "异常",
  "state-loading": "加载", "state-sleep": "休眠", "state-wave": "挥手",
  "state-idea": "灵光", "state-love": "喜爱", "state-cheer": "庆祝", "state-focus": "专注",
  "scene-coffee": "咖啡", "scene-crown": "皇冠", "scene-explore": "探索", "scene-idea": "灵感",
  "scene-warning": "提醒", "scene-empty-box": "空箱子",
  "scene-search": "搜索", "scene-review": "检查", "scene-trace": "轨迹", "scene-archive": "归档",
} satisfies Record<AvatarKey, string>;

const images = import.meta.glob<string>("./assets/mascot/*.webp", { eager: true, query: "?url", import: "default" });

export function illustration(key: IllustrationKey): string {
  const url = images[`./assets/mascot/${key}.webp`];
  if (!url) throw new Error(`缺少 Tomia 插画：${key}`);
  return url;
}

export function presetAvatar(key: string): string | undefined {
  return Object.hasOwn(avatarLabels, key) ? illustration(key as AvatarKey) : undefined;
}
