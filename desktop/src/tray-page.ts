import { createHash } from "node:crypto";

export interface RectLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TrayPopoverRenderOptions {
  vibrancy?: boolean;
}

export const TRAY_POPOVER_WIDTH = 320;
export const TRAY_POPOVER_MIN_HEIGHT = 160;
export const TRAY_POPOVER_MAX_HEIGHT = 520;

export function computeTrayPopoverBounds(
  trayBounds: RectLike,
  workArea: RectLike,
  size: { width: number; height: number },
  platform: NodeJS.Platform = process.platform,
): RectLike {
  const width = Math.min(size.width, Math.max(240, workArea.width - 16));
  const height = Math.min(size.height, Math.max(160, workArea.height - 16));
  const margin = 8;
  const gap = 8;
  const hasTrayRect = trayBounds.width > 0 || trayBounds.height > 0;

  let x: number;
  let y: number;
  if (!hasTrayRect) {
    x = workArea.x + workArea.width - width - margin;
    y = platform === "darwin" ? workArea.y + gap : workArea.y + workArea.height - height - gap;
  } else {
    x = Math.round(trayBounds.x + trayBounds.width / 2 - width / 2);
    const trayCenterY = trayBounds.y + trayBounds.height / 2;
    const workCenterY = workArea.y + workArea.height / 2;
    y = trayCenterY < workCenterY
      ? Math.max(workArea.y + gap, trayBounds.y + trayBounds.height + gap)
      : trayBounds.y - height - gap;
  }

  const clampedX = Math.max(workArea.x + margin, Math.min(x, workArea.x + workArea.width - width - margin));
  const clampedY = Math.max(workArea.y + gap, Math.min(y, workArea.y + workArea.height - height - gap));
  return { x: Math.round(clampedX), y: Math.round(clampedY), width: Math.round(width), height: Math.round(height) };
}

const style = `
:root{
  color-scheme:light;
  --bg:#FFFFFF;
  --border:rgba(24,24,24,0.08);
  --hover:rgba(24,24,24,0.05);
  --active:rgba(24,24,24,0.09);
  --text:#181818;
  --muted:#6A6A6A;
  --ok:#16794B;
  --warn:#9A6310;
  --err:#C13842;
}
:root[data-theme="dark"]{
  color-scheme:dark;
  --bg:#181818;
  --border:rgba(255,255,255,0.10);
  --hover:rgba(255,255,255,0.08);
  --active:rgba(255,255,255,0.12);
  --text:#F5F5F7;
  --muted:#8E8E93;
  --ok:#4DC48B;
  --warn:#E0AE58;
  --err:#E67E85;
}
@media (prefers-color-scheme:dark){
  :root:not([data-theme="light"]){
    color-scheme:dark;
    --bg:#181818;
    --border:rgba(255,255,255,0.10);
    --hover:rgba(255,255,255,0.08);
    --active:rgba(255,255,255,0.12);
    --text:#F5F5F7;
    --muted:#8E8E93;
    --ok:#4DC48B;
    --warn:#E0AE58;
    --err:#E67E85;
  }
}
*{box-sizing:border-box;user-select:none;-webkit-user-select:none}
html,body{
  margin:0;padding:0;background:transparent;overflow:hidden;
  font-family:"Geist",-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI",sans-serif;
  font-size:14px;line-height:1.4;font-weight:400;
  color:var(--text);-webkit-font-smoothing:antialiased;
}
button{font-family:inherit;outline:none}
button:focus-visible{box-shadow:0 0 0 2px var(--muted)}

.shell{
  width:100%;
  background:var(--bg);
  border:1px solid var(--border);
  border-radius:16px;
  padding:20px 16px 16px;
  display:flex;flex-direction:column;gap:20px;
}
body[data-vibrancy="true"] .shell{
  background:transparent;
  border-color:transparent;
}

.header{
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  padding:0 8px;
}
.title{
  margin:0;font-size:18px;font-weight:600;line-height:1.25;
  letter-spacing:-0.02em;color:var(--text);
}
.status{
  display:inline-flex;align-items:center;gap:8px;flex-shrink:0;
  font-size:14px;font-weight:400;color:var(--muted);
}
.dot{
  width:8px;height:8px;border-radius:999px;background:var(--muted);flex-shrink:0;
}
.status.connected .dot,.conn-dot.connected{background:var(--ok)}
.status.connecting .dot,.status.reconnecting .dot,.conn-dot.connecting,.conn-dot.reconnecting{
  background:var(--warn);animation:pulse 1.2s ease-in-out infinite;
}
.status.error .dot,.conn-dot.error{background:var(--err)}
@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.85)}}

.list-section{display:flex;flex-direction:column;gap:4px}
.conn-list{
  display:flex;flex-direction:column;gap:4px;
  max-height:240px;overflow-y:auto;
}
.conn-list::-webkit-scrollbar{width:4px}
.conn-list::-webkit-scrollbar-thumb{background:var(--border);border-radius:999px}

.conn-wrap{display:flex;flex-direction:column}
.conn-row{
  position:relative;display:flex;align-items:center;
  border-radius:12px;transition:background 120ms ease;
}
.conn-row:hover,.conn-row:focus-within{background:var(--hover)}
.conn-item{
  width:100%;min-height:44px;border:0;background:transparent;color:var(--text);
  border-radius:12px;padding:8px 12px;
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  cursor:pointer;text-align:left;font-size:14px;font-weight:500;
}
.conn-item:active{background:var(--active)}
.conn-item:disabled{opacity:.6;cursor:default}
.conn-main{display:flex;align-items:center;gap:12px;min-width:0;flex:1}
.conn-dot{width:8px;height:8px;border-radius:999px;background:var(--muted);flex-shrink:0}
.conn-name{
  font-size:14px;font-weight:500;line-height:1.4;color:var(--text);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}
.conn-error{
  padding:0 12px 8px 32px;font-size:12px;line-height:1.4;color:var(--err);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
}

.row-actions{
  position:absolute;right:8px;top:50%;transform:translateY(-50%);
  display:flex;align-items:center;gap:4px;
  opacity:0;pointer-events:none;transition:opacity 120ms ease;
}
.conn-row:hover .row-actions,.conn-row:focus-within .row-actions,.row-actions.visible{
  opacity:1;pointer-events:auto;
}
.icon-btn{
  width:28px;height:28px;border:0;border-radius:8px;background:transparent;
  color:var(--muted);padding:0;display:inline-flex;align-items:center;justify-content:center;
  cursor:pointer;transition:background 120ms ease,color 120ms ease;
}
.icon-btn:hover:not(:disabled){background:var(--active);color:var(--text)}
.icon-btn:disabled{opacity:.4;cursor:default}
.icon-btn.copied{color:var(--ok)}
.icon-box{
  width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;
  color:var(--muted);flex-shrink:0;
}
.row-arrow{pointer-events:none}

.add-remote{
  width:100%;height:40px;border:0;background:transparent;
  color:var(--muted);border-radius:12px;padding:0 12px;
  display:flex;align-items:center;gap:8px;
  font-size:14px;font-weight:400;cursor:pointer;
  transition:color 120ms ease,background 120ms ease,opacity 120ms ease;
}
.add-remote:hover,.add-remote:focus-visible{color:var(--text);background:var(--hover)}
.add-remote.subtle{opacity:0}
.list-section:hover .add-remote.subtle,.list-section:focus-within .add-remote.subtle{opacity:1}

.update-btn{
  width:100%;height:40px;border:0;border-radius:12px;padding:0 12px;
  display:flex;align-items:center;justify-content:center;gap:8px;
  background:var(--ok);color:#fff;font-size:14px;font-weight:600;cursor:pointer;
  transition:opacity 120ms ease;
}
.update-btn:hover{opacity:.9}
.update-btn:disabled{opacity:.5;cursor:default}
.update-btn[hidden]{display:none}

.footer{
  display:flex;align-items:center;justify-content:space-between;gap:8px;
  padding:0 4px;
}
.foot-btn{
  height:36px;border:0;border-radius:8px;background:transparent;color:var(--muted);
  padding:0 8px;display:inline-flex;align-items:center;justify-content:center;
  font-size:14px;font-weight:400;cursor:pointer;
  transition:background 120ms ease,color 120ms ease;
}
.foot-btn:hover:not(:disabled){background:var(--hover);color:var(--text)}
.foot-btn:disabled{opacity:.48;cursor:default}
.foot-btn.confirm{color:var(--warn);font-weight:500}
.foot-btn.quit:hover{color:var(--err)}

svg{display:block;flex-shrink:0}
`;

const script = String.raw`
const api = window.tomiaTray;
const byId = (id) => document.getElementById(id);
const statusLabel = { idle: '未启动', connecting: '启动中', connected: '运行中', reconnecting: '重连中', error: '异常' };
let currentState = null;
let copiedTimer = null;
let restartConfirmTimer = null;
let restartArmed = false;
const pendingIds = new Set();
const inlineErrors = new Map();

function createIcon(paths) {
  const ns = 'http://www.w3.org/2000/svg';
  const box = document.createElement('span');
  box.className = 'icon-box';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  for (const spec of paths) {
    const el = document.createElementNS(ns, spec.tag);
    for (const [k, v] of Object.entries(spec.attrs)) el.setAttribute(k, v);
    svg.appendChild(el);
  }
  box.appendChild(svg);
  return box;
}

function createCopyIcon(copied) {
  if (copied) {
    return createIcon([
      { tag: 'path', attrs: { d: 'M5 12.5L10 17.5L19 7.5', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' } },
    ]);
  }
  return createIcon([
    { tag: 'rect', attrs: { x: '8', y: '8', width: '12', height: '12', rx: '2.5', stroke: 'currentColor', 'stroke-width': '1.5' } },
    { tag: 'path', attrs: { d: 'M16 8V6.5C16 5.12 14.88 4 13.5 4H6.5C5.12 4 4 5.12 4 6.5V13.5C4 14.88 5.12 16 6.5 16H8', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round' } },
  ]);
}

function createArrowIcon() {
  return createIcon([
    { tag: 'path', attrs: { d: 'M9 6L15 12L9 18', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' } },
  ]);
}

function syncHeight() {
  const shell = byId('shell');
  if (!shell) return;
  const h = Math.ceil(shell.getBoundingClientRect().height);
  if (h > 0) api.resize(h);
}

function resetRestartConfirm() {
  restartArmed = false;
  if (restartConfirmTimer) {
    clearTimeout(restartConfirmTimer);
    restartConfirmTimer = null;
  }
  const btn = byId('btn-restart');
  if (!btn) return;
  btn.classList.remove('confirm');
  btn.textContent = currentState && currentState.restarting ? '重启中…' : '重启引擎';
}

async function handleOpenConnection(id) {
  if (pendingIds.has(id)) return;
  inlineErrors.delete(id);
  pendingIds.add(id);
  if (currentState) render(currentState);
  try {
    await api.openConnection(id);
  } catch (err) {
    inlineErrors.set(id, err && err.message ? err.message : '连接失败');
  } finally {
    pendingIds.delete(id);
    if (currentState) render(currentState);
  }
}

function render(state) {
  currentState = state;
  if (state.resolvedTheme === 'light' || state.resolvedTheme === 'dark') {
    document.documentElement.dataset.theme = state.resolvedTheme;
  } else {
    delete document.documentElement.dataset.theme;
  }

  const statusEl = byId('status');
  const effectiveStatus = state.restarting ? 'reconnecting' : (state.localStatus || 'idle');
  statusEl.className = 'status ' + effectiveStatus;
  byId('status-text').textContent = state.restarting ? '重启中' : (statusLabel[effectiveStatus] || '未启动');

  const restartBtn = byId('btn-restart');
  restartBtn.disabled = Boolean(state.restarting);
  if (state.restarting) {
    resetRestartConfirm();
    restartBtn.textContent = '重启中…';
  } else if (!restartArmed) {
    restartBtn.textContent = '重启引擎';
  }

  const activeId = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.connId : null;
  const list = byId('conn-list');
  list.textContent = '';
  const items = Array.isArray(state.connections) ? state.connections : [];
  let hasRemote = false;

  for (const item of items) {
    if (item.kind !== 'local') hasRemote = true;
    const isPending = pendingIds.has(item.id);
    const wrap = document.createElement('div');
    wrap.className = 'conn-wrap';

    const row = document.createElement('div');
    row.className = 'conn-row';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'conn-item';
    btn.dataset.connId = item.id;
    btn.disabled = isPending;
    btn.addEventListener('click', () => { void handleOpenConnection(item.id); });

    const main = document.createElement('div');
    main.className = 'conn-main';

    const dot = document.createElement('span');
    const dotStatus = isPending ? 'connecting' : (item.status || 'idle');
    dot.className = 'conn-dot ' + dotStatus;

    const name = document.createElement('span');
    name.className = 'conn-name';
    name.textContent = item.kind === 'local' && item.name === '本机' ? '本机工作区' : item.name;

    main.append(dot, name);
    btn.appendChild(main);
    row.appendChild(btn);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    if (item.kind === 'local') {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'icon-btn';
      copyBtn.title = '复制本机工作台链接';
      copyBtn.setAttribute('aria-label', '复制本机工作台链接');
      copyBtn.disabled = !state.hasLocalUrl;
      copyBtn.appendChild(createCopyIcon(false));
      copyBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        const ok = await api.copyLocalUrl();
        if (!ok) return;
        copyBtn.classList.add('copied');
        actions.classList.add('visible');
        copyBtn.textContent = '';
        copyBtn.appendChild(createCopyIcon(true));
        if (copiedTimer) clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => {
          copyBtn.classList.remove('copied');
          actions.classList.remove('visible');
          copyBtn.textContent = '';
          copyBtn.appendChild(createCopyIcon(false));
        }, 1500);
      });
      actions.appendChild(copyBtn);
    }

    const arrow = createArrowIcon();
    arrow.classList.add('row-arrow');
    actions.appendChild(arrow);
    row.appendChild(actions);
    wrap.appendChild(row);

    const errText = inlineErrors.get(item.id) || item.error;
    if (errText) {
      const errEl = document.createElement('div');
      errEl.className = 'conn-error';
      errEl.textContent = errText;
      errEl.title = errText;
      wrap.appendChild(errEl);
    }

    list.appendChild(wrap);
  }

  const addRemote = byId('btn-add-remote');
  if (addRemote) {
    addRemote.classList.toggle('subtle', hasRemote);
  }

  const updateBtn = byId('btn-update');
  if (updateBtn) {
    const upd = state.update;
    if (upd && upd.phase === 'downloaded') {
      updateBtn.hidden = false;
      updateBtn.textContent = '重启以更新到 ' + (upd.latestVersion ? 'v' + upd.latestVersion : '新版本');
    } else {
      updateBtn.hidden = true;
    }
  }

  if (activeId) {
    const prev = list.querySelector('button[data-conn-id="' + CSS.escape(activeId) + '"]');
    if (prev) prev.focus();
  }

  requestAnimationFrame(syncHeight);
}

byId('btn-manage').addEventListener('click', () => { void api.openManager(); });
byId('btn-add-remote').addEventListener('click', () => { void api.openManager(); });
byId('btn-restart').addEventListener('click', () => {
  if (currentState && currentState.restarting) return;
  if (!restartArmed) {
    restartArmed = true;
    const btn = byId('btn-restart');
    btn.classList.add('confirm');
    btn.textContent = '确认重启？';
    if (restartConfirmTimer) clearTimeout(restartConfirmTimer);
    restartConfirmTimer = setTimeout(resetRestartConfirm, 3000);
    return;
  }
  resetRestartConfirm();
  void api.restartLocal();
});
byId('btn-update').addEventListener('click', () => {
  const btn = byId('btn-update');
  btn.disabled = true;
  btn.textContent = '正在重启安装…';
  void api.installUpdate();
});
byId('btn-quit').addEventListener('click', () => { void api.quit(); });

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    resetRestartConfirm();
    void api.hide();
    return;
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const items = Array.from(document.querySelectorAll('#conn-list .conn-item'));
    if (items.length === 0) return;
    event.preventDefault();
    const currentIndex = items.indexOf(document.activeElement);
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const nextIndex = currentIndex === -1
      ? (delta > 0 ? 0 : items.length - 1)
      : (currentIndex + delta + items.length) % items.length;
    items[nextIndex].focus();
    return;
  }
  if (event.key === 'Enter' && document.activeElement === document.body) {
    event.preventDefault();
    void handleOpenConnection('local');
  }
});

window.addEventListener('blur', resetRestartConfirm);
api.onStateChanged((next) => render(next));
api.getState().then((initial) => render(initial)).catch(() => undefined);
`;

export function renderTrayPopoverPage(options: TrayPopoverRenderOptions = {}): string {
  const styleHash = sha256Base64(style);
  const scriptHash = sha256Base64(script);
  const vibrancyAttr = options.vibrancy ? ' data-vibrancy="true"' : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'sha256-${styleHash}'; connect-src 'none'; img-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tomia</title>
<style>${style}</style>
</head>
<body${vibrancyAttr}>
<div id="shell" class="shell">
  <header class="header">
    <h1 class="title">Tomia</h1>
    <span id="status" class="status"><span class="dot"></span><span id="status-text">启动中</span></span>
  </header>

  <section class="list-section">
    <div id="conn-list" class="conn-list" role="listbox" aria-label="工作区连接"></div>
    <button id="btn-add-remote" type="button" class="add-remote">
      <span class="icon-box" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
          <path d="M12 5V19M5 12H19" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
        </svg>
      </span>
      <span>连接远程工作区</span>
    </button>
  </section>

  <button id="btn-update" type="button" class="update-btn" hidden></button>

  <footer class="footer">
    <button id="btn-manage" type="button" class="foot-btn">管理连接</button>
    <button id="btn-restart" type="button" class="foot-btn" title="重启本机引擎">重启引擎</button>
    <button id="btn-quit" type="button" class="foot-btn quit">退出</button>
  </footer>
</div>
<script>${script}</script>
</body>
</html>`;
}

function sha256Base64(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64");
}
