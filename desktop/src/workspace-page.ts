import { createHash } from "node:crypto";

export const WORKSPACE_BAR_HEIGHT = 48;

const style = `
:root{color-scheme:light dark;--bg:#fff;--text:#111113;--muted:#71717a;--line:#e8e8ec;--active:#f4f4f5}
@media(prefers-color-scheme:dark){:root{--bg:#111113;--text:#ececef;--muted:#7c7c86;--line:#242429;--active:#242429}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:12px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
header{height:48px;display:flex;align-items:center;gap:6px;border-bottom:1px solid var(--line);padding:0 12px;-webkit-app-region:drag}
body.mac header{padding-left:84px}body.overlay header{padding-right:150px}
nav{display:flex;align-items:center;gap:4px;overflow-x:auto;scrollbar-width:none;max-width:calc(100% - 54px);-webkit-app-region:no-drag}
.tab{display:flex;align-items:center;border:1px solid transparent;border-radius:8px;flex-shrink:0}.tab.active{background:var(--active);border-color:var(--line)}
button{background:transparent;border:0;color:inherit;font:inherit;cursor:pointer;border-radius:7px;height:30px;padding:0 10px;-webkit-app-region:no-drag}
button:hover{background:var(--active)}button:focus-visible{outline:2px solid #668ad8;outline-offset:-2px}.select{display:flex;align-items:center;gap:7px;max-width:210px}.name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kind{font-size:10px;color:var(--muted)}.close{padding:0 7px;color:var(--muted)}
.dot{width:6px;height:6px;border-radius:50%;background:var(--muted);flex-shrink:0}.dot.connected{background:#54a879}.dot.running,.dot.connecting,.dot.reconnecting{background:#668ad8}.dot.waiting{background:#da9b38}.dot.error{background:#d9797f}.dot.done{background:#54a879}
.spacer{flex:1}#error{position:fixed;top:52px;left:12px;right:12px;padding:12px;background:var(--bg);border:1px solid #d9797f;border-radius:8px;white-space:pre-wrap}#error:empty{display:none}
`;

const script = String.raw`
const api = window.tomiaWorkspace;
const tabs = document.getElementById('tabs');
const error = document.getElementById('error');
const run = (promise) => promise.catch((err) => { error.textContent = String(err.message || err); });
function render(state) {
  tabs.replaceChildren();
  for (const item of state.tabs) {
    const box = document.createElement('div');
    box.className = 'tab' + (item.active ? ' active' : '');
    const select = document.createElement('button');
    select.className = 'select'; select.setAttribute('role', 'tab'); select.setAttribute('aria-selected', String(item.active));
    select.title = item.name + ' · ' + item.label;
    const dot = document.createElement('span'); dot.className = 'dot ' + item.status;
    const name = document.createElement('span'); name.className = 'name'; name.textContent = item.name;
    const kind = document.createElement('span'); kind.className = 'kind'; kind.textContent = item.kind === 'local' ? '' : item.kind.toUpperCase();
    select.append(dot, name, kind); select.onclick = () => run(api.select(item.id));
    box.append(select);
    box.oncontextmenu = (event) => { event.preventDefault(); run(api.menu(item.id)); };
    if (item.kind !== 'local') {
      const close = document.createElement('button'); close.className = 'close'; close.textContent = '×'; close.title = '关闭连接标签';
      close.setAttribute('aria-label', '关闭 ' + item.name); close.onclick = () => run(api.close(item.id)); box.append(close);
    }
    tabs.append(box);
  }
}
api.onState(render);
run(api.getState().then(render));
document.getElementById('add').onclick = () => run(api.manager());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Tab' && event.ctrlKey) { event.preventDefault(); run(api.cycle(event.shiftKey ? -1 : 1)); }
});
`;

export function renderWorkspacePage(platform: NodeJS.Platform): string {
  const hash = (value: string) => createHash("sha256").update(value).digest("base64");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(style)}'"><style>${style}</style></head><body class="${platform === "darwin" ? "mac" : "overlay"}"><header><nav id="tabs" role="tablist" aria-label="设备连接"></nav><button id="add" title="远程与连接" aria-label="添加连接">＋</button><span class="spacer"></span></header><div id="error" role="alert"></div><script>${script}</script></body></html>`;
}
