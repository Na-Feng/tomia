import { useId } from "react";
import type { CollabRoleId } from "../../types";
import { illustration, type IllustrationKey } from "../mascotAssets";

export type MascotMood =
  | "idle" | "loading" | "thinking" | "coding" | "happy" | "sleep"
  | "alert" | "idea" | "thinking-talk" | "waiting" | "shield" | "crown";

export type MascotAccessory = "none" | "laptop" | "crown" | "pen" | "magnifier" | "pack" | "shield";

const S = {
  fur: "var(--mascot-fur)", furShade: "var(--mascot-fur-shade)", line: "var(--mascot-line)",
  aqua: "var(--mascot-accent)", aquaDeep: "var(--mascot-accent-deep)", ink: "var(--mascot-eye)",
  outline: "var(--mascot-outline)", glass: "var(--mascot-glass)", blush: "var(--mascot-blush)",
  specular: "var(--brand-specular)", gold: "var(--warn)", danger: "var(--err)",
} as const;

type EyeKind = "normal" | "sparkle" | "happy" | "closed" | "wide" | "focus";
type MouthKind = "smile" | "grin" | "open" | "sleep" | "flat";

const MOOD: Record<MascotMood, { eye: EyeKind; mouth: MouthKind }> = {
  idle: { eye: "normal", mouth: "smile" },
  loading: { eye: "sparkle", mouth: "smile" },
  thinking: { eye: "sparkle", mouth: "flat" },
  coding: { eye: "focus", mouth: "smile" },
  happy: { eye: "happy", mouth: "grin" },
  sleep: { eye: "closed", mouth: "sleep" },
  alert: { eye: "wide", mouth: "open" },
  idea: { eye: "sparkle", mouth: "grin" },
  "thinking-talk": { eye: "wide", mouth: "smile" },
  waiting: { eye: "normal", mouth: "flat" },
  shield: { eye: "normal", mouth: "smile" },
  crown: { eye: "sparkle", mouth: "grin" },
};

const ACCESSORY: Record<MascotMood, MascotAccessory> = {
  idle: "none", loading: "none", thinking: "none", coding: "laptop", happy: "none",
  sleep: "none", alert: "none", idea: "none", "thinking-talk": "none", waiting: "none",
  shield: "shield", crown: "crown",
};

const ROLE: Record<CollabRoleId, { mood: MascotMood; accessory: MascotAccessory }> = {
  analyst: { mood: "thinking", accessory: "magnifier" },
  executor: { mood: "coding", accessory: "laptop" },
  reviewer: { mood: "happy", accessory: "pen" },
  deliverer: { mood: "crown", accessory: "pack" },
};

function Eye({ x, kind, right }: { x: number; kind: EyeKind; right?: boolean }) {
  const y = 43.5;
  if (kind === "happy") {
    return <path d={`M${x - 5.2} ${y + 1.2}q5.2-6.8 10.4 0`} fill="none" stroke={S.ink} strokeWidth={2.9} strokeLinecap="round" />;
  }
  if (kind === "closed") {
    return <path d={`M${x - 4.8} ${y + 0.2}q4.8 3.6 9.6 0`} fill="none" stroke={S.ink} strokeWidth={2.5} strokeLinecap="round" />;
  }
  const rx = kind === "wide" ? 5.6 : 5.2;
  const ry = kind === "wide" ? 6.2 : 5.8;
  return (
    <g>
      <ellipse cx={x} cy={y} rx={rx} ry={ry} fill={S.ink} />
      {right && (kind === "sparkle" || kind === "focus") ? (
        <path
          d={`M${x + 0.6} ${y - 3.6}q.7 2.8 3.5 3.5q-2.8.7-3.5 3.5q-.7-2.8-3.5-3.5q2.8-.7 3.5-3.5z`}
          fill={S.aqua}
        />
      ) : (
        <>
          <circle cx={x + 1.6} cy={y - 2.1} r={1.85} fill={S.specular} />
          <circle cx={x - 1.7} cy={y + 2.1} r={0.95} fill={S.specular} opacity={0.78} />
        </>
      )}
    </g>
  );
}

function Mouth({ kind }: { kind: MouthKind }) {
  if (kind === "grin") {
    return (
      <g>
        <path d="M44.5 50.8q2.75 3.2 5.5 0q2.75 3.2 5.5 0" fill="none" stroke={S.ink} strokeWidth={2.0} strokeLinecap="round" strokeLinejoin="round" />
        <path d="M47.2 52.3q2.8 4.4 5.6 0z" fill={S.blush} opacity={0.85} />
      </g>
    );
  }
  if (kind === "open") {
    return <ellipse cx={50} cy={52.8} rx={2.8} ry={3.2} fill={S.ink} />;
  }
  if (kind === "flat") {
    return <path d="M46.8 52.2q3.2 1.2 6.4 0" fill="none" stroke={S.ink} strokeWidth={2.0} strokeLinecap="round" />;
  }
  if (kind === "sleep") {
    return <circle cx={50} cy={52.6} r={1.8} fill={S.ink} opacity={0.75} />;
  }
  return <path d="M44.5 51.2q2.75 3.2 5.5 0q2.75 3.2 5.5 0" fill="none" stroke={S.ink} strokeWidth={2.0} strokeLinecap="round" strokeLinejoin="round" />;
}

function Body({ mood, accessory, furFill, tailFill }: { mood: MascotMood; accessory: MascotAccessory; furFill: string; tailFill: string }) {
  const waving = mood === "happy";
  const hasFrontProp = accessory === "laptop";
  return (
    <g>
      <ellipse cx={50} cy={89.5} rx={23} ry={4.2} fill={S.outline} opacity={0.18} />
      <path
        d={waving ? "M67 82c11 1 18-5 19-14 .7-5-3.2-7.8-6.4-5.2-2.2 1.8-1.4 5 1 5.2 2.4.2 2.6 5.4-2.2 7.2-3.5 1.3-7.4 1.2-11.4 0z" : "M66 82.5c10 1.2 17-3.5 19-11.5 1.2-4.8-1.6-8.8-5.2-7.6-2.8.9-2.8 4.4-.5 5.4 2.2 1 1.6 5-2.8 6.8-3.2 1.3-6.8 1.5-10.5.5z"}
        fill={furFill}
        stroke={S.outline}
        strokeWidth={2.6}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <path
        d={waving ? "M75.5 76.2c5.2-.6 9.5-3.5 10.2-8.2.4-2.5-1.2-4.3-3-3.6" : "M74.5 76.8c5.2-.6 9.2-3.4 10.2-7.8.6-2.5-.6-4.4-2.3-4"}
        fill="none"
        stroke={tailFill}
        strokeWidth={4.2}
        strokeLinecap="round"
      />
      <path
        d="M31.5 85.5c-1.8-10.5 1.8-24 10.5-27.5h16c8.7 3.5 12.3 17 10.5 27.5-.7 3.2-3.2 4.5-6.5 4.5H38c-3.3 0-5.8-1.3-6.5-4.5z"
        fill={furFill}
        stroke={S.outline}
        strokeWidth={2.7}
        strokeLinejoin="round"
      />
      <ellipse cx={50} cy={76.5} rx={10.5} ry={9.5} fill={S.furShade} opacity={0.65} />
      {waving ? (
        <g>
          <path d="M65.5 66.5c6-2 10.5-6.5 11.8-12.2" fill="none" stroke={S.outline} strokeWidth={8.6} strokeLinecap="round" />
          <path d="M65.5 66.5c6-2 10.5-6.5 11.8-12.2" fill="none" stroke={furFill} strokeWidth={3.8} strokeLinecap="round" />
          <ellipse cx={38.5} cy={73.5} rx={5.2} ry={3.8} fill={furFill} stroke={S.outline} strokeWidth={2.4} />
        </g>
      ) : !hasFrontProp ? (
        <g>
          <ellipse cx={39.5} cy={75.5} rx={5.0} ry={3.6} fill={furFill} stroke={S.outline} strokeWidth={2.4} />
          <ellipse cx={60.5} cy={75.5} rx={5.0} ry={3.6} fill={furFill} stroke={S.outline} strokeWidth={2.4} />
        </g>
      ) : null}
    </g>
  );
}

function Head({ mood, uid, furFill, earFill }: { mood: MascotMood; uid: string; furFill: string; earFill: string }) {
  const m = MOOD[mood];
  const headPath = "M36 22.5q14-3 28 0c5.5-5.5 10.2-10.5 13.8-10.8 2.8-.2 4.8 2 4.6 5.2-.3 4.8-1.2 10.8-1.8 15.8 4.4 6.2 4.6 15.8-1.8 22.8-6.4 7-17.2 9.5-28.8 9.5s-22.4-2.5-28.8-9.5c-6.4-7-6.2-16.6-1.8-22.8-.6-5-1.5-11-1.8-15.8-.2-3.2 1.8-5.4 4.6-5.2 3.6.3 8.3 5.3 13.8 10.8z";
  return (
    <g transform={mood === "idea" || mood === "alert" ? "translate(0 -1.2)" : undefined}>
      <defs>
        <clipPath id={`head-clip-${uid}`}>
          <path d={headPath} />
        </clipPath>
      </defs>
      <path d={headPath} fill={furFill} stroke={S.outline} strokeWidth={2.7} strokeLinejoin="round" />
      <g clipPath={`url(#head-clip-${uid})`}>
        <ellipse cx={50} cy={63.5} rx={36} ry={13} fill={S.furShade} opacity={0.55} />
        <path d="M23.5 28.5 22.6 16.5l10.2 8.2z" fill={earFill} opacity={0.9} />
        <path d="M76.5 28.5 77.4 16.5l-10.2 8.2z" fill={earFill} opacity={0.9} />
      </g>
      <path d={headPath} fill="none" stroke={S.outline} strokeWidth={2.7} strokeLinejoin="round" />
      <ellipse cx={28.5} cy={50.2} rx={4.6} ry={2.4} fill={S.blush} opacity={0.42} />
      <ellipse cx={71.5} cy={50.2} rx={4.6} ry={2.4} fill={S.blush} opacity={0.42} />
      <Eye x={37.5} kind={m.eye} />
      <Eye x={62.5} kind={m.eye} right />
      <path d="M47.8 48.2h4.4q.8 0 .4.8l-1.9 2.2q-.7.7-1.4 0l-1.9-2.2q-.4-.8.4-.8z" fill={S.blush} />
      <Mouth kind={m.mouth} />
      <g stroke={S.line} strokeWidth={1.6} strokeLinecap="round" opacity={0.38}>
        <path d="M10.5 44.5l7.2 1.2M11.5 50.8l6.8-.8" />
        <path d="M89.5 44.5l-7.2 1.2M88.5 50.8l-6.8-.8" />
      </g>
    </g>
  );
}

function Accessories({ mood, accessory, furFill, uid }: { mood: MascotMood; accessory: MascotAccessory; furFill: string; uid: string }) {
  return (
    <>
      {accessory === "laptop" && (
        <g>
          <rect x={30.5} y={70.5} width={39} height={20.5} rx={4} fill={`url(#lap-${uid})`} stroke={S.outline} strokeWidth={2.3} />
          <rect x={26.5} y={89.5} width={47} height={4} rx={2} fill={S.furShade} stroke={S.outline} strokeWidth={2.1} />
          <path d="M50 76.2q.85 3.4 4.2 4.2q-3.35.85-4.2 4.2q-.85-3.35-4.2-4.2q3.35-.8 4.2-4.2z" fill={S.aqua} />
          <ellipse cx={30.5} cy={76.5} rx={4.6} ry={3.5} fill={furFill} stroke={S.outline} strokeWidth={2.2} />
          <ellipse cx={69.5} cy={76.5} rx={4.6} ry={3.5} fill={furFill} stroke={S.outline} strokeWidth={2.2} />
        </g>
      )}
      {accessory === "magnifier" && (
        <g>
          <circle cx={75.5} cy={67} r={9.2} fill={S.glass} stroke={S.aquaDeep} strokeWidth={2.8} />
          <path d="M71.5 63.5a5.5 5.5 0 0 1 4-2.2" fill="none" stroke={S.specular} strokeWidth={2} strokeLinecap="round" opacity={0.85} />
          <path d="M82 73.5l6.5 6.5" stroke={S.outline} strokeWidth={3.6} strokeLinecap="round" />
        </g>
      )}
      {accessory === "pen" && (
        <g transform="translate(75 64) rotate(24)">
          <rect x={-3.2} y={-10} width={6.4} height={19} rx={2.4} fill={S.aqua} stroke={S.outline} strokeWidth={2.1} />
          <path d="M-3.2 8.5L0 14l3.2-5.5z" fill={furFill} stroke={S.outline} strokeWidth={2} strokeLinejoin="round" />
          <circle cx={0} cy={13} r={1} fill={S.ink} />
        </g>
      )}
      {accessory === "pack" && (
        <g>
          <rect x={67.5} y={67} width={17} height={14.5} rx={3.5} fill={S.aqua} stroke={S.outline} strokeWidth={2.2} />
          <path d="M76 67v14.5M67.5 74.2h17" stroke={furFill} strokeWidth={2.2} />
        </g>
      )}
      {accessory === "shield" && (
        <g transform="translate(74 68)">
          <path d="M0-11 9.5-7.5v6.5c0 5.5-3.8 9.6-9.5 11.8C-5.7 8.6-9.5 4.5-9.5-1v-6.5z" fill={S.aqua} stroke={S.outline} strokeWidth={2.1} strokeLinejoin="round" />
          <path d="M-3.6-.5l2.5 2.6 4.8-5" fill="none" stroke={S.specular} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
        </g>
      )}
      {(accessory === "crown" || mood === "crown") && (
        <g transform="translate(50 15.5) rotate(-4)">
          <path d="M-11.5 8.5-10-2.5l5.5 4.8L0-5.8l4.5 8.1 5.5-4.8 1.5 11z" fill={S.gold} stroke={S.outline} strokeWidth={2.1} strokeLinejoin="round" />
          <circle cx={0} cy={4} r={1.8} fill={S.aqua} />
        </g>
      )}
      {mood === "sleep" && (
        <g fill="none" stroke={S.aqua} strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.4}>
          <path d="M76 26h6.5l-6.5 8h6.5" />
          <path d="M85.5 14.5h4.8l-4.8 5.8h4.8" strokeWidth={2} opacity={0.8} />
        </g>
      )}
      {mood === "alert" && (
        <g transform="translate(84 18)">
          <circle cx={0} cy={0} r={8.5} fill={S.danger} stroke={S.outline} strokeWidth={2} />
          <path d="M0-4v4.5" stroke={S.specular} strokeWidth={2.3} strokeLinecap="round" />
          <circle cx={0} cy={3.5} r={1.25} fill={S.specular} />
        </g>
      )}
      {mood === "idea" && (
        <g transform="translate(83 18)">
          <circle cx={0} cy={0} r={6.8} fill={S.gold} stroke={S.outline} strokeWidth={2} />
          <circle cx={-2} cy={-2} r={1.6} fill={S.specular} opacity={0.85} />
          <path d="M-2.4 9h4.8" stroke={S.outline} strokeWidth={2.1} strokeLinecap="round" />
          <path d="M0-11.8v-2.2M10.5-6l2-1.8M-10.5-6l-2-1.8" stroke={S.gold} strokeWidth={2.2} strokeLinecap="round" />
        </g>
      )}
      {mood === "waiting" && (
        <g transform="translate(80 18)">
          <rect x={-11} y={-6} width={22} height={12} rx={6} fill={furFill} stroke={S.outline} strokeWidth={2} />
          <circle cx={-4.5} cy={0} r={1.5} fill={S.aqua} />
          <circle cx={0} cy={0} r={1.5} fill={S.aqua} opacity={0.75} />
          <circle cx={4.5} cy={0} r={1.5} fill={S.aqua} opacity={0.5} />
        </g>
      )}
    </>
  );
}

export function TomiaMascot({
  name,
  role,
  size = 32,
  alt = "",
  className = "",
  motion = "none",
}: {
  name?: MascotMood;
  role?: CollabRoleId;
  size?: number;
  alt?: string;
  className?: string;
  motion?: "none" | "float" | "pulse" | "bounce" | "breathe";
}) {
  const uid = useId().replace(/:/g, "");
  const mood = role ? ROLE[role].mood : name ?? "idle";
  const accessory = role ? ROLE[role].accessory : ACCESSORY[mood];
  const motionClass = motion === "float" ? "animate-mascot-float" : motion === "pulse" ? "animate-pulse" : motion === "bounce" ? "animate-mascot-bounce" : motion === "breathe" ? "animate-mascot-breathe" : "";
  const furFill = `url(#fur-${uid})`;
  const earFill = `url(#ear-${uid})`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      role={alt ? "img" : undefined}
      aria-label={alt || undefined}
      aria-hidden={alt ? undefined : true}
      focusable={false}
      className={`select-none shrink-0 overflow-visible ${motionClass} ${className}`.trim()}
      style={{ width: size, height: size }}
    >
      <defs>
        <radialGradient id={`glow-${uid}`} cx="50%" cy="48%" r="48%">
          <stop offset="0%" stopColor={S.aqua} stopOpacity={0.22} />
          <stop offset="62%" stopColor={S.aqua} stopOpacity={0.07} />
          <stop offset="100%" stopColor={S.aqua} stopOpacity={0} />
        </radialGradient>
        <linearGradient id={`fur-${uid}`} x1="50%" y1="0%" x2="50%" y2="100%">
          <stop offset="0%" stopColor={S.fur} />
          <stop offset="100%" stopColor={S.furShade} />
        </linearGradient>
        <linearGradient id={`ear-${uid}`} x1="50%" y1="0%" x2="50%" y2="100%">
          <stop offset="0%" stopColor={S.aqua} />
          <stop offset="100%" stopColor={S.aquaDeep} />
        </linearGradient>
        <linearGradient id={`lap-${uid}`} x1="50%" y1="0%" x2="50%" y2="100%">
          <stop offset="0%" stopColor={S.line} />
          <stop offset="100%" stopColor={S.ink} />
        </linearGradient>
      </defs>
      <circle cx={50} cy={52} r={46} fill={`url(#glow-${uid})`} />
      <Body mood={mood} accessory={accessory} furFill={furFill} tailFill={earFill} />
      <Head mood={mood} uid={uid} furFill={furFill} earFill={earFill} />
      <Accessories mood={mood} accessory={accessory} furFill={furFill} uid={uid} />
    </svg>
  );
}

export function TomiaBrandMark({ size = 20, className = "" }: { size?: number; className?: string }) {
  const uid = useId().replace(/:/g, "");
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" aria-hidden focusable={false} className={`select-none shrink-0 ${className}`.trim()} style={{ width: size, height: size }}>
      <defs>
        <linearGradient id={`bm-bg-${uid}`} x1="15%" y1="0%" x2="85%" y2="100%">
          <stop offset="0%" stopColor={S.aquaDeep} />
          <stop offset="55%" stopColor={S.outline} />
          <stop offset="100%" stopColor={S.ink} />
        </linearGradient>
        <linearGradient id={`bm-fur-${uid}`} x1="50%" y1="12%" x2="50%" y2="94%">
          <stop offset="0%" stopColor={S.specular} />
          <stop offset="100%" stopColor={S.furShade} />
        </linearGradient>
      </defs>
      <rect x={2} y={2} width={96} height={96} rx={26} fill={`url(#bm-bg-${uid})`} />
      <rect x={3.5} y={3.5} width={93} height={93} rx={24.5} fill="none" stroke={S.specular} strokeOpacity={0.16} strokeWidth={2.5} />
      <path
        d="M34.5 29q15.5-3.4 31 0c6.6-6.6 12-12.5 16.4-12.5 3.4 0 5.6 2.6 5.2 6.6-.4 5.4-1.5 12-2.2 17.6 5.8 7.5 5.6 20-2.5 29C74.8 78.3 62.8 81.8 50 81.8s-24.8-3.5-32.4-12.1c-8.1-9-8.3-21.5-2.5-29-.7-5.6-1.8-12.2-2.2-17.6-.4-4 1.8-6.6 5.2-6.6 4.4 0 9.8 5.9 16.4 12.5z"
        fill={`url(#bm-fur-${uid})`}
      />
      <path d="M22.5 34.5 22 23.2l10.5 7.8zM77.5 34.5 78 23.2l-10.5 7.8z" fill={S.aqua} />
      <ellipse cx={24} cy={62.5} rx={5.8} ry={3.2} fill={S.blush} opacity={0.62} />
      <ellipse cx={76} cy={62.5} rx={5.8} ry={3.2} fill={S.blush} opacity={0.62} />
      <ellipse cx={35.2} cy={53.2} rx={6.8} ry={7.6} fill={S.ink} />
      <circle cx={37.5} cy={50.4} r={2.4} fill={S.specular} />
      <ellipse cx={64.8} cy={53.2} rx={6.8} ry={7.6} fill={S.ink} />
      <path d="M65.4 48q1.05 4.2 5.1 5.1q-4.05.95-5.1 5.1q-1.05-4.15-5.1-5.1q4.05-.9 5.1-5.1z" fill={S.aqua} />
      <path d="M43 64.2q3.5 4.2 7 0q3.5 4.2 7 0" fill="none" stroke={S.ink} strokeWidth={3.6} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function TomiaHeroBanner({ className = "" }: { className?: string }) {
  return (
    <div className={`mx-auto flex w-full max-w-[300px] flex-col items-center gap-1.5 ${className}`.trim()}>
      <div className="relative h-[120px] w-[192px] animate-mascot-float" aria-hidden="true">
        <img src={illustration("hero-idle")} width={192} height={120} alt="" className="hero-idle transition-opacity" />
        <img src={illustration("hero-typing")} width={192} height={120} alt="" className="hero-typing absolute inset-0 opacity-0 transition-opacity" />
      </div>
      <div className="flex items-center gap-2 text-ui font-semibold tracking-wide">
        <TomiaBrandMark size={18} />
        <span>Tomia</span>
      </div>
      <div className="text-xs text-[var(--muted)]">想聊什么，直接说就好</div>
    </div>
  );
}

export function MascotLoading({ label, className = "" }: { label: string; className?: string }) {
  return (
    <div className={`flex flex-col items-center justify-center gap-3 ${className}`.trim()}>
      <img src={illustration("state-loading")} width={64} height={64} alt="" className="animate-mascot-breathe" />
      <div className="text-ui text-[var(--muted)]">{label}</div>
    </div>
  );
}

export function MascotEmpty({
  name,
  title,
  description,
  size = 52,
  className = "",
}: {
  name: Extract<IllustrationKey, `scene-${string}`>;
  title: string;
  description?: string;
  size?: number;
  className?: string;
}) {
  return (
    <div className={`flex flex-col items-center justify-center gap-2 text-center ${className}`.trim()}>
      <img src={illustration(name)} width={size} height={size} alt="" />
      <div className="text-ui font-medium">{title}</div>
      {description ? <div className="text-xs text-[var(--muted)]">{description}</div> : null}
    </div>
  );
}
