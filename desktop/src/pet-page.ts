const FALLBACK_CAT_SVG = `<svg viewBox="0 0 120 76" width="120" height="76" xmlns="http://www.w3.org/2000/svg"><g fill="#F4F4F5" stroke="#242428" stroke-width="4" stroke-linejoin="round"><path d="M38 22Q60 15 82 22L92 8Q98 6 98 15L94 34Q102 48 92 60Q80 70 60 70Q40 70 28 60Q18 48 26 34L22 15Q22 6 28 8Z"/></g><path d="M30 28L28 16L39 24Z" fill="#6C84A0"/><path d="M90 28L92 16L81 24Z" fill="#6C84A0"/><circle cx="46" cy="44" r="4.5" fill="#242428"/><circle cx="74" cy="44" r="4.5" fill="#242428"/><path d="M53 53Q56.5 57 60 53Q63.5 57 67 53" fill="none" stroke="#242428" stroke-width="3" stroke-linecap="round"/></svg>`;

export interface PetSpriteStateSpec {
  row: number;
  frames: number;
  durations: number[];
}

export interface PetSpriteManifest {
  spriteVersion: number;
  image: string;
  cellWidth: number;
  cellHeight: number;
  columns: number;
  rows: number;
  states: Record<string, PetSpriteStateSpec>;
  look?: {
    startRow: number;
    rows: number;
    angles: number;
    stepDeg: number;
    deadzonePx?: number;
  };
}

export interface PetPageAssets {
  idleUrl?: string;
  typingUrl?: string;
  waitingUrl?: string;
  doneUrl?: string;
  errorUrl?: string;
  offlineUrl?: string;
  spriteSheet?: {
    url: string;
    manifest: PetSpriteManifest;
  };
}

export function renderPetPage(assets: PetPageAssets): string {
  const idleSrc = assets.idleUrl || `data:image/svg+xml;charset=utf-8,${encodeURIComponent(FALLBACK_CAT_SVG)}`;
  const typingSrc = assets.typingUrl || idleSrc;
  const waitingSrc = assets.waitingUrl || idleSrc;
  const doneSrc = assets.doneUrl || idleSrc;
  const errorSrc = assets.errorUrl || idleSrc;
  const offlineSrc = assets.offlineUrl || idleSrc;
  const sprite = assets.spriteSheet;
  const useSprite = Boolean(sprite?.url && sprite?.manifest?.columns > 0 && sprite?.manifest?.rows > 0);
  const displayW = 96;
  const displayH = useSprite
    ? Math.round(displayW * (sprite!.manifest.cellHeight / sprite!.manifest.cellWidth))
    : 98;
  const manifestJson = useSprite ? JSON.stringify(sprite!.manifest).replaceAll("<", "\\u003c") : "null";

  return `<!doctype html>
<html lang="zh-CN" data-theme="dark" data-mood="idle" data-renderer="${useSprite ? "sprite" : "static"}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<title>Tomia Pet</title>
<style>
  :root {
    --bg-bubble: rgba(255, 255, 255, 0.96);
    --border-bubble: rgba(17, 17, 19, 0.12);
    --text: #111113;
    --muted: #71717A;
    --accent: #6C84A0;
    --ok: #1D7A4C;
    --warn: #9A5B13;
    --err: #B8323A;
    --shadow: 0 8px 24px rgba(0, 0, 0, 0.16), 0 1px 3px rgba(0, 0, 0, 0.08);
    --cat-filter: drop-shadow(0 6px 12px rgba(17, 17, 19, 0.18));
  }
  :root[data-theme="dark"] {
    --bg-bubble: rgba(23, 23, 26, 0.94);
    --border-bubble: rgba(255, 255, 255, 0.13);
    --text: #ECECEF;
    --muted: #9B9BA6;
    --accent: #8CAAD0;
    --ok: #5CB388;
    --warn: #CFA054;
    --err: #D9797F;
    --shadow: 0 10px 28px rgba(0, 0, 0, 0.45), 0 1px 2px rgba(0, 0, 0, 0.35);
    --cat-filter: brightness(0.95) contrast(0.99) drop-shadow(0 8px 16px rgba(0, 0, 0, 0.46));
  }
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; -webkit-user-select: none; }
  html, body {
    width: 100%; height: 100%; overflow: hidden;
    background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", sans-serif;
    color: var(--text);
  }
  .root {
    position: relative;
    width: 100%; height: 100%;
    display: flex; flex-direction: column; align-items: center; justify-content: flex-end;
    padding-bottom: 6px;
  }
  .bubble {
    position: relative;
    max-width: 184px;
    min-width: 72px;
    margin-bottom: 6px;
    padding: 6px 10px;
    border-radius: 12px;
    background: var(--bg-bubble);
    border: 1px solid var(--border-bubble);
    box-shadow: var(--shadow);
    text-align: center;
    cursor: pointer;
    opacity: 0;
    transform: translateY(6px) scale(0.96);
    pointer-events: none;
    transition: opacity 0.2s ease, transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), border-color 0.2s ease;
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
  }
  .bubble::after {
    content: "";
    position: absolute;
    left: 50%; bottom: -5px;
    width: 8px; height: 8px;
    background: var(--bg-bubble);
    border-right: 1px solid var(--border-bubble);
    border-bottom: 1px solid var(--border-bubble);
    transform: translateX(-50%) rotate(45deg);
  }
  .root.bubble-open .bubble,
  .root:hover .bubble.has-title {
    opacity: 1;
    transform: translateY(0) scale(1);
    pointer-events: auto;
  }
  .bubble-title {
    display: flex; align-items: center; justify-content: center; gap: 5px;
    font-size: 11px; font-weight: 600; line-height: 1.3;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .bubble-detail {
    margin-top: 2px;
    font-size: 10px; line-height: 1.3;
    color: var(--muted);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .dot {
    width: 6px; height: 6px; border-radius: 999px; flex-shrink: 0;
    background: var(--muted);
  }
  [data-mood="running"] .dot { background: var(--accent); animation: pulse 1.4s ease-in-out infinite; }
  [data-mood="waiting"] .dot { background: var(--warn); animation: pulse 1.1s ease-in-out infinite; }
  [data-mood="waiting"] .bubble { border-color: color-mix(in srgb, var(--warn) 45%, var(--border-bubble)); }
  [data-mood="done"] .dot { background: var(--ok); }
  [data-mood="error"] .dot { background: var(--err); }
  [data-mood="error"] .bubble { border-color: color-mix(in srgb, var(--err) 45%, var(--border-bubble)); }

  .stage {
    position: relative;
    width: ${displayW}px; height: ${displayH}px;
    cursor: grab;
    transform-origin: center bottom;
    transition: opacity 0.25s ease, transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .ground-shadow {
    position: absolute; left: 50%; bottom: 1px;
    width: 60px; height: 9px;
    border-radius: 999px;
    background: rgba(17, 17, 19, 0.24);
    filter: blur(4px);
    transform: translateX(-50%);
    pointer-events: none;
    transition: transform 0.25s ease, opacity 0.25s ease;
  }
  :root[data-theme="dark"] .ground-shadow { background: rgba(0, 0, 0, 0.48); }
  .stage:active { cursor: grabbing; }
  .stage.dragging .ground-shadow { opacity: 0.32; transform: translateX(-50%) scale(0.72); }
  [data-mood="offline"] .stage { opacity: 0.78; }
  [data-renderer="static"][data-mood="idle"] .stage { opacity: 0.96; animation: breathe 3.6s ease-in-out infinite; }
  [data-renderer="static"][data-mood="running"] .stage { opacity: 1; animation: working-wiggle 1.4s ease-in-out infinite; }
  [data-renderer="static"][data-mood="waiting"] .stage { opacity: 1; animation: alert-hop 1.9s ease-in-out infinite; }
  [data-renderer="static"][data-mood="done"] .stage { opacity: 1; animation: happy-hop 0.9s ease-in-out 2; }
  [data-renderer="static"][data-mood="error"] .stage { opacity: 1; animation: error-shake 0.55s ease-in-out 2; }
  .root:hover .stage { opacity: 1; }
  .stage.petted { animation: pet-bounce 0.48s cubic-bezier(0.34, 1.56, 0.64, 1) !important; }

  .halo {
    position: absolute; inset: 12px 10px 8px;
    border-radius: 999px;
    pointer-events: none;
    opacity: 0;
    filter: blur(14px);
    transition: opacity 0.3s ease, background 0.3s ease;
  }
  [data-mood="running"] .halo { opacity: 0.26; background: var(--accent); animation: halo-pulse 2s ease-in-out infinite; }
  [data-mood="waiting"] .halo { opacity: 0.32; background: var(--warn); animation: halo-pulse 1.5s ease-in-out infinite; }
  [data-mood="done"] .halo { opacity: 0.26; background: var(--ok); }
  [data-mood="error"] .halo { opacity: 0.28; background: var(--err); }

  .cat-rig {
    position: absolute; inset: 0;
    width: ${displayW}px; height: ${displayH}px;
    pointer-events: none;
    transform-origin: center bottom;
    will-change: transform;
    filter: var(--cat-filter);
  }
  [data-renderer="sprite"] .cat-rig[data-anim="idle"],
  [data-renderer="sprite"] .cat-rig[data-anim="look"] { animation: sprite-breathe 3.4s ease-in-out infinite; }
  [data-renderer="sprite"] .cat-rig[data-anim="hover"] { animation: sprite-hover 1.6s ease-in-out infinite; }
  [data-renderer="sprite"] .cat-rig[data-anim="running"] { animation: sprite-work 0.68s ease-in-out infinite; }
  [data-renderer="sprite"] .cat-rig[data-anim="waiting"] { animation: sprite-wait 2.1s ease-in-out infinite; }
  [data-renderer="sprite"] .cat-rig[data-anim="done"] { animation: sprite-done 0.85s ease-in-out infinite; }
  [data-renderer="sprite"] .cat-rig[data-anim="error"] { animation: sprite-error 0.9s ease-in-out infinite; }
  [data-renderer="sprite"] .cat-rig[data-anim="offline"] { animation: sprite-sleep 4.2s ease-in-out infinite; }
  [data-renderer="sprite"] .cat-rig[data-anim="pet"] { animation: sprite-pet 0.92s ease-in-out infinite; }
  [data-renderer="sprite"] .cat-rig[data-anim="drag"] { transform-origin: 50% 18%; }

  .cat-sprite {
    position: absolute; inset: 0;
    width: ${displayW}px; height: ${displayH}px;
    background-repeat: no-repeat;
    background-position: 0px 0px;
    pointer-events: none;
    image-rendering: auto;
    will-change: opacity;
  }
  .cat-img {
    position: absolute; inset: 0;
    width: ${displayW}px; height: ${displayH}px;
    object-fit: contain;
    pointer-events: none;
    opacity: 0;
    filter: var(--cat-filter);
    transition: opacity 0.22s ease;
  }
  [data-renderer="static"][data-mood="idle"] .cat-idle { opacity: 1; }
  [data-renderer="static"][data-mood="idle"] .root:hover .cat-idle { opacity: 0; }
  [data-renderer="static"][data-mood="idle"] .root:hover .cat-typing { opacity: 1; }
  [data-renderer="static"][data-mood="running"] .cat-typing { opacity: 1; }
  [data-renderer="static"][data-mood="waiting"] .cat-waiting { opacity: 1; }
  [data-renderer="static"][data-mood="done"] .cat-done { opacity: 1; }
  [data-renderer="static"][data-mood="error"] .cat-error { opacity: 1; }
  [data-renderer="static"][data-mood="offline"] .cat-offline { opacity: 1; }

  .badge {
    position: absolute; right: 2px; top: 4px;
    min-width: 18px; height: 18px; padding: 0 5px;
    border-radius: 999px;
    display: none; align-items: center; justify-content: center;
    font-size: 10px; font-weight: 700; font-variant-numeric: tabular-nums;
    color: #fff;
    border: 1.5px solid var(--bg-bubble);
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.22);
  }
  .badge.visible { display: flex; }
  [data-mood="running"] .badge { background: var(--accent); }
  [data-mood="waiting"] .badge { background: var(--warn); }
  [data-mood="done"] .badge { background: var(--ok); }
  [data-mood="error"] .badge { background: var(--err); }

  .heart {
    position: absolute; left: 50%; top: 8px;
    font-size: 13px; color: var(--accent);
    pointer-events: none;
    animation: float-heart 0.85s ease-out forwards;
  }

  @keyframes breathe { 0%, 100% { transform: scale(1, 1) translateY(0); } 50% { transform: scale(1.015, 0.985) translateY(-1px); } }
  @keyframes working-wiggle { 0%, 100% { transform: translateY(0) rotate(0deg); } 25% { transform: translateY(-2.5px) rotate(-1.5deg); } 75% { transform: translateY(-2.5px) rotate(1.5deg); } }
  @keyframes alert-hop { 0%, 70%, 100% { transform: translateY(0); } 80% { transform: translateY(-5px); } 90% { transform: translateY(0); } }
  @keyframes happy-hop { 0%, 100% { transform: translateY(0) scale(1); } 45% { transform: translateY(-6px) scale(1.03); } }
  @keyframes error-shake { 0%, 100% { transform: translateX(0); } 25% { transform: translateX(-3px); } 75% { transform: translateX(3px); } }
  @keyframes pet-bounce { 0% { transform: scale(1); } 35% { transform: scale(1.08, 0.94); } 70% { transform: scale(0.97, 1.04); } 100% { transform: scale(1); } }
  @keyframes pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.45; transform: scale(0.85); } }
  @keyframes halo-pulse { 0%, 100% { transform: scale(0.96); } 50% { transform: scale(1.06); } }
  @keyframes float-heart { 0% { opacity: 0; transform: translate(-50%, 0) scale(0.6); } 25% { opacity: 1; } 100% { opacity: 0; transform: translate(-50%, -26px) scale(1.1); } }
  @keyframes sprite-breathe { 0%, 100% { transform: translate3d(0, 0, 0) scale(1, 1); } 50% { transform: translate3d(0, -1px, 0) scale(1.012, 0.99); } }
  @keyframes sprite-hover { 0%, 100% { transform: translate3d(0, -1px, 0) scale(1.015); } 50% { transform: translate3d(0, -2.5px, 0) scale(1.022); } }
  @keyframes sprite-work { 0%, 100% { transform: translate3d(0, 0, 0) rotate(0deg); } 25% { transform: translate3d(0, -1.6px, 0) rotate(-0.8deg); } 75% { transform: translate3d(0, -1.6px, 0) rotate(0.8deg); } }
  @keyframes sprite-wait { 0%, 68%, 100% { transform: translate3d(0, 0, 0) scale(1, 1); } 78% { transform: translate3d(0, -4px, 0) scale(0.985, 1.02); } 88% { transform: translate3d(0, 0, 0) scale(1.02, 0.98); } }
  @keyframes sprite-done { 0%, 100% { transform: translate3d(0, 0, 0) scale(1, 1); } 45% { transform: translate3d(0, -3.5px, 0) scale(1.018, 1.018); } }
  @keyframes sprite-error { 0%, 65%, 100% { transform: translate3d(0, 0, 0); } 75% { transform: translate3d(-1.5px, 0, 0); } 85% { transform: translate3d(1.5px, 0, 0); } }
  @keyframes sprite-sleep { 0%, 100% { transform: translate3d(0, 0, 0) scale(1, 1); } 50% { transform: translate3d(0, 0.5px, 0) scale(1.018, 0.982); } }
  @keyframes sprite-pet { 0%, 100% { transform: translate3d(0, 0, 0) scale(1, 1); } 35% { transform: translate3d(0, 1px, 0) scale(1.03, 0.97); } 70% { transform: translate3d(0, -1px, 0) scale(0.99, 1.015); } }
  @media (prefers-reduced-motion: reduce) {
    .stage, .cat-rig, .halo, .dot { animation: none !important; }
  }
</style>
</head>
<body>
  <div id="root" class="root">
    <div id="bubble" class="bubble" role="button" tabindex="0">
      <div class="bubble-title"><span class="dot"></span><span id="bubble-title">Tomia · 待命</span></div>
      <div id="bubble-detail" class="bubble-detail" style="display:none"></div>
    </div>
    <div id="stage" class="stage" title="左键打开 · 拖拽移动 · 双击摸头 · 右键菜单">
      <div class="ground-shadow"></div>
      <div class="halo"></div>
      ${useSprite
        ? `<div id="cat-rig" class="cat-rig" data-anim="idle">
        <div id="cat-sprite-a" class="cat-sprite" style="background-image:url('${sprite!.url}');background-size:${sprite!.manifest.columns * displayW}px ${sprite!.manifest.rows * displayH}px;opacity:1;z-index:2"></div>
        <div id="cat-sprite-b" class="cat-sprite" style="background-image:url('${sprite!.url}');background-size:${sprite!.manifest.columns * displayW}px ${sprite!.manifest.rows * displayH}px;opacity:0;z-index:1"></div>
      </div>`
        : `<img id="cat-idle" class="cat-img cat-idle" src="${idleSrc}" alt="Tomia" draggable="false" />
      <img id="cat-typing" class="cat-img cat-typing" src="${typingSrc}" alt="" draggable="false" />
      <img id="cat-waiting" class="cat-img cat-waiting" src="${waitingSrc}" alt="" draggable="false" />
      <img id="cat-done" class="cat-img cat-done" src="${doneSrc}" alt="" draggable="false" />
      <img id="cat-error" class="cat-img cat-error" src="${errorSrc}" alt="" draggable="false" />
      <img id="cat-offline" class="cat-img cat-offline" src="${offlineSrc}" alt="" draggable="false" />`}
      <div id="badge" class="badge"></div>
    </div>
  </div>
<script>
(() => {
  const api = window.tomiaPet;
  const html = document.documentElement;
  const root = document.getElementById("root");
  const bubble = document.getElementById("bubble");
  const bubbleTitle = document.getElementById("bubble-title");
  const bubbleDetail = document.getElementById("bubble-detail");
  const stage = document.getElementById("stage");
  const catRig = document.getElementById("cat-rig");
  const spriteA = document.getElementById("cat-sprite-a");
  const spriteB = document.getElementById("cat-sprite-b");
  const catSprite = Boolean(catRig && spriteA && spriteB);
  const catIdle = document.getElementById("cat-idle");
  const catTyping = document.getElementById("cat-typing");
  const badge = document.getElementById("badge");
  const spriteManifest = ${manifestJson};
  const cellDisplayW = ${displayW};
  const cellDisplayH = ${displayH};
  const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let current = null;
  let activeAnimMood = "idle";
  let activeLayer = 0;
  let lastBgPos = "";
  let fadeTimer = null;
  let hoverActive = false;
  let petActive = false;
  let petTimer = null;
  let lookAngleIndex = null;
  let frameIndex = 0;
  let frameTimer = null;
  let dragging = false;
  let moved = false;
  let startScreenX = 0;
  let startScreenY = 0;
  let lastScreenX = 0;
  let lastScreenY = 0;
  let dragTilt = 0;
  let dragTargetTilt = 0;
  let dragRaf = null;

  function setSpritePos(pos, instant) {
    if (!catSprite || pos === lastBgPos) return;
    lastBgPos = pos;
    if (fadeTimer !== null) {
      window.clearTimeout(fadeTimer);
      fadeTimer = null;
    }
    const front = activeLayer === 0 ? spriteA : spriteB;
    const back = activeLayer === 0 ? spriteB : spriteA;
    if (reducedMotion || instant) {
      front.style.transition = "none";
      front.style.backgroundPosition = pos;
      front.style.opacity = "1";
      front.style.zIndex = "2";
      back.style.transition = "none";
      back.style.opacity = "0";
      back.style.zIndex = "1";
      return;
    }
    back.style.transition = "none";
    back.style.backgroundPosition = pos;
    back.style.opacity = "0";
    back.style.zIndex = "3";
    front.style.transition = "none";
    front.style.opacity = "1";
    front.style.zIndex = "2";
    void back.offsetWidth;
    back.style.transition = "opacity 55ms linear";
    back.style.opacity = "1";
    activeLayer = activeLayer === 0 ? 1 : 0;
    fadeTimer = window.setTimeout(() => {
      fadeTimer = null;
      front.style.transition = "none";
      front.style.opacity = "0";
      front.style.zIndex = "1";
      back.style.zIndex = "2";
    }, 62);
  }

  function stepDragPhysics() {
    if (!catRig) { dragRaf = null; return; }
    dragTargetTilt *= 0.84;
    dragTilt += (dragTargetTilt - dragTilt) * 0.24;
    if (!dragging && Math.abs(dragTilt) < 0.08 && Math.abs(dragTargetTilt) < 0.08) {
      dragTilt = 0;
      dragTargetTilt = 0;
      catRig.style.transform = "";
      dragRaf = null;
      return;
    }
    const lift = dragging && moved ? -4 : 0;
    catRig.style.transform = "translate3d(0," + lift + "px,0) rotate(" + dragTilt.toFixed(2) + "deg)";
    dragRaf = window.requestAnimationFrame(stepDragPhysics);
  }

  function kickDragPhysics(dx) {
    if (!catRig || reducedMotion) return;
    dragTargetTilt = Math.max(-14, Math.min(14, dragTargetTilt + dx * 0.55));
    if (dragRaf === null) dragRaf = window.requestAnimationFrame(stepDragPhysics);
  }

  function drawSpriteFrame(mood, col, instant) {
    if (!catSprite || !spriteManifest || !spriteManifest.states) return;
    const spec = spriteManifest.states[mood] || spriteManifest.states.idle;
    if (!spec) return;
    const safeCol = col % Math.max(1, spec.frames);
    setSpritePos((-safeCol * cellDisplayW) + "px " + (-spec.row * cellDisplayH) + "px", Boolean(instant));
  }

  function drawLookFrame(angleIdx) {
    if (!catSprite || !spriteManifest || !spriteManifest.look) return false;
    const cols = Math.max(1, spriteManifest.columns || 4);
    const total = spriteManifest.look.angles || 16;
    const safeIdx = ((angleIdx % total) + total) % total;
    const row = spriteManifest.look.startRow + Math.floor(safeIdx / cols);
    const col = safeIdx % cols;
    setSpritePos((-col * cellDisplayW) + "px " + (-row * cellDisplayH) + "px", false);
    return true;
  }

  function stopSpriteTimer() {
    if (frameTimer !== null) {
      window.clearTimeout(frameTimer);
      frameTimer = null;
    }
  }

  function startSpriteLoop(mood) {
    if (!catSprite || !spriteManifest) return;
    let targetMood = mood;
    if (dragging && moved && spriteManifest.states.drag) {
      targetMood = "drag";
    } else if (petActive && spriteManifest.states.pet) {
      targetMood = "pet";
    } else if (hoverActive && mood === "idle" && spriteManifest.states.hover) {
      targetMood = "hover";
    }
    if (targetMood === "idle" && !hoverActive && !dragging && !petActive && !reducedMotion && lookAngleIndex !== null && spriteManifest.look) {
      stopSpriteTimer();
      activeAnimMood = "look";
      if (catRig) catRig.dataset.anim = "look";
      drawLookFrame(lookAngleIndex);
      return;
    }
    if (activeAnimMood === targetMood && frameTimer !== null) return;
    activeAnimMood = targetMood;
    if (catRig) catRig.dataset.anim = targetMood;
    frameIndex = 0;
    stopSpriteTimer();
    const spec = spriteManifest.states[targetMood] || spriteManifest.states.idle;
    if (!spec) return;
    drawSpriteFrame(targetMood, 0, false);
    if (reducedMotion || spec.frames <= 1) return;
    const tick = () => {
      const durations = spec.durations || [];
      const delay = durations[frameIndex % durations.length] || 180;
      frameTimer = window.setTimeout(() => {
        frameIndex = (frameIndex + 1) % spec.frames;
        drawSpriteFrame(targetMood, frameIndex);
        tick();
      }, delay);
    };
    tick();
  }

  function render(state) {
    if (!state) return;
    current = state;
    html.dataset.theme = state.resolvedTheme || "dark";
    html.dataset.mood = state.mood || "idle";
    if (catSprite) startSpriteLoop(state.mood || "idle");
    const hasTitle = Boolean(state.bubbleTitle);
    bubble.classList.toggle("has-title", hasTitle);
    root.classList.toggle("bubble-open", Boolean(state.showBubble && hasTitle));
    bubbleTitle.textContent = state.bubbleTitle || "Tomia";
    if (state.bubbleDetail) {
      bubbleDetail.textContent = state.bubbleDetail;
      bubbleDetail.style.display = "block";
    } else {
      bubbleDetail.textContent = "";
      bubbleDetail.style.display = "none";
    }
    if (state.badgeText) {
      badge.textContent = state.badgeText;
      badge.classList.add("visible");
    } else {
      badge.textContent = "";
      badge.classList.remove("visible");
    }
  }

  stage.addEventListener("mouseenter", () => {
    hoverActive = true;
    if (catSprite) {
      startSpriteLoop((current && current.mood) || "idle");
    } else if (html.dataset.mood === "idle" && catIdle && catTyping) {
      catIdle.style.opacity = "0";
      catTyping.style.opacity = "1";
    }
  });
  stage.addEventListener("mouseleave", () => {
    hoverActive = false;
    if (catSprite) {
      startSpriteLoop((current && current.mood) || "idle");
    } else if (catIdle && catTyping) {
      catIdle.style.opacity = "";
      catTyping.style.opacity = "";
    }
  });

  stage.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    dragging = true;
    moved = false;
    startScreenX = lastScreenX = event.screenX;
    startScreenY = lastScreenY = event.screenY;
    stage.setPointerCapture(event.pointerId);
  });
  stage.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    const dx = event.screenX - lastScreenX;
    const dy = event.screenY - lastScreenY;
    lastScreenX = event.screenX;
    lastScreenY = event.screenY;
    if (!moved && Math.hypot(event.screenX - startScreenX, event.screenY - startScreenY) > 4) {
      moved = true;
      stage.classList.add("dragging");
      if (catSprite) startSpriteLoop((current && current.mood) || "idle");
    }
    if (moved && (dx || dy)) {
      api.moveBy(dx, dy);
      kickDragPhysics(dx);
    }
  });
  const endDrag = (event, cancelled) => {
    if (!dragging) return;
    const wasMoved = moved;
    dragging = false;
    moved = false;
    stage.classList.remove("dragging");
    try { stage.releasePointerCapture(event.pointerId); } catch {}
    if (catSprite) startSpriteLoop((current && current.mood) || "idle");
    if (wasMoved) {
      api.dragEnd();
    } else if (!cancelled) {
      api.focusTarget(current && current.targetThreadId, current && current.targetSourceId);
    }
  };
  stage.addEventListener("pointerup", (event) => endDrag(event, false));
  stage.addEventListener("pointercancel", (event) => endDrag(event, true));

  stage.addEventListener("dblclick", (event) => {
    event.preventDefault();
    stage.classList.remove("petted");
    void stage.offsetWidth;
    stage.classList.add("petted");
    if (catSprite && spriteManifest && spriteManifest.states && spriteManifest.states.pet) {
      petActive = true;
      if (petTimer !== null) window.clearTimeout(petTimer);
      startSpriteLoop((current && current.mood) || "idle");
      const petDurations = spriteManifest.states.pet.durations || [140, 280, 280, 220];
      const totalMs = petDurations.reduce((sum, ms) => sum + ms, 0);
      petTimer = window.setTimeout(() => {
        petTimer = null;
        petActive = false;
        startSpriteLoop((current && current.mood) || "idle");
      }, Math.max(900, totalMs));
    }
    const heart = document.createElement("span");
    heart.className = "heart";
    heart.textContent = "✦";
    stage.appendChild(heart);
    window.setTimeout(() => heart.remove(), 900);
  });

  bubble.addEventListener("click", () => {
    api.focusTarget(current && current.targetThreadId, current && current.targetSourceId);
  });

  window.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    api.openContextMenu();
  });

  if (catSprite) startSpriteLoop("idle");
  if (api.onLookAngleChanged) {
    api.onLookAngleChanged((idx) => {
      lookAngleIndex = typeof idx === "number" ? idx : null;
      if (catSprite && ((current && current.mood) || "idle") === "idle") {
        startSpriteLoop("idle");
      }
    });
  }
  api.onStateChanged(render);
  void api.getState().then(render);
})();
</script>
</body>
</html>`;
}
