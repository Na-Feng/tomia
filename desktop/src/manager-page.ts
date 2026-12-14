import { createHash } from "node:crypto";

const style = `
:root{color-scheme:light dark;--bg:#f7f0e5;--panel:#fffaf1;--text:#28231d;--muted:#71685c;--line:#ddd0bf;--accent:#805c34;--accent-text:#fffaf1;--danger:#9d3f32;--ok:#3f7251;--input:#fffefa}
@media (prefers-color-scheme:dark){:root{--bg:#1d1a16;--panel:#29241f;--text:#eee5d8;--muted:#afa294;--line:#4a4036;--accent:#d0a56f;--accent-text:#211b15;--danger:#e08a7c;--ok:#8fc7a5;--input:#211d19}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{max-width:920px;margin:0 auto;padding:18px}h1{font-size:20px;margin:0}h2{font-size:15px;margin:0 0 10px}.row{display:flex;gap:8px;align-items:center}.top{justify-content:space-between;margin-bottom:14px;-webkit-app-region:drag;min-height:32px}.top button,.top input{-webkit-app-region:no-drag}.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;margin-bottom:12px}.conn{display:grid;grid-template-columns:1fr auto;gap:8px;padding:9px 0;border-top:1px solid var(--line)}.conn:first-child{border-top:0;padding-top:0}.name{font-weight:650}.meta,.status{color:var(--muted);font-size:12px}.status.connected{color:var(--ok)}.status.error{color:var(--danger)}button{border:1px solid var(--line);border-radius:7px;background:transparent;color:var(--text);padding:5px 9px;font:inherit;cursor:pointer}button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-text)}button.danger{color:var(--danger)}button:disabled{opacity:.5;cursor:default}.actions{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}.wide{grid-column:1/-1}label{display:grid;gap:4px;color:var(--muted);font-size:12px}input{background:var(--input);border:1px solid var(--line);border-radius:7px;color:var(--text);font:inherit;padding:7px 8px;width:100%}input[type=checkbox]{width:auto}.check{display:flex;align-items:center;gap:7px;margin-top:19px}.form-actions{margin-top:12px;justify-content:flex-end}.message{min-height:18px;margin-top:8px;font-size:12px}.message.error{color:var(--danger)}.message.ok{color:var(--ok)}.tabs{display:flex;gap:6px;margin-bottom:10px}.tabs button.active{background:var(--accent);border-color:var(--accent);color:var(--accent-text)}
`;

const script = String.raw`
const api = window.tomiaManager;
let connections = [];
let activeKind = 'ssh';
const byId = (id) => document.getElementById(id);
const statusText = { idle: '未连接', connecting: '连接中', connected: '已连接', reconnecting: '重连中', error: '错误' };
function setMessage(text, ok) {
  const node = byId('message');
  node.textContent = text || '';
  node.className = 'message ' + (ok ? 'ok' : 'error');
}
function collectInput(kind) {
  const prefix = kind === 'ssh' ? 's-' : 'h-';
  const value = (name) => byId(prefix + name).value.trim();
  if (kind === 'ssh') {
    const port = value('port') ? Number(value('port')) : undefined;
    const remoteWebPort = value('remote-port') ? Number(value('remote-port')) : undefined;
    return {
      id: value('id') || undefined,
      kind: 'ssh',
      name: value('name'),
      host: value('host'),
      user: value('user') || undefined,
      port,
      identityFile: value('identity') || undefined,
      remoteProjectDir: value('project') || undefined,
      remoteWebPort,
      token: byId('s-token').value
    };
  }
  return {
    id: value('id') || undefined,
    kind: 'https',
    name: value('name'),
    baseUrl: value('url'),
    token: byId('h-token').value,
    allowInsecureHttp: byId('h-insecure').checked
  };
}
function fillForm(item) {
  setKind(item.kind === 'https' ? 'https' : 'ssh');
  if (item.kind === 'local') return;
  if (item.kind === 'https') {
    byId('h-id').value = item.id;
    byId('h-name').value = item.name;
    byId('h-url').value = item.detail || '';
    byId('h-token').value = '';
    byId('h-insecure').checked = /^http:\/\//.test(item.detail || '');
    return;
  }
  const detail = item.detail || '';
  const match = detail.match(/^(?:(.*)@)?([^:]+)(?::(\d+))?$/);
  byId('s-id').value = item.id;
  byId('s-name').value = item.name;
  byId('s-host').value = match ? match[2] : '';
  byId('s-user').value = match && match[1] ? match[1] : '';
  byId('s-port').value = match && match[3] ? match[3] : '22';
  byId('s-token').value = '';
}
function button(text, className, action) {
  const node = document.createElement('button');
  node.textContent = text;
  if (className) node.className = className;
  node.addEventListener('click', action);
  return node;
}
function renderList() {
  const list = byId('connections');
  list.textContent = '';
  for (const item of connections) {
    const row = document.createElement('div');
    row.className = 'conn';
    const info = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = item.name + ' · ' + item.kind;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = item.detail || item.id;
    const state = document.createElement('div');
    state.className = 'status ' + item.status;
    state.textContent = statusText[item.status] + (item.error ? ' · ' + item.error : '');
    info.append(name, meta, state);
    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.append(button('打开', '', () => run(() => api.open(item.id, false))));
    actions.append(button('新窗口', '', () => run(() => api.open(item.id, true))));
    if (item.kind !== 'local') {
      actions.append(button('编辑', '', () => fillForm(item)));
      if (item.kind === 'ssh') actions.append(button('断开', '', () => run(() => api.disconnect(item.id))));
      actions.append(button('删除', 'danger', () => run(async () => {
        if (!window.confirm('删除连接「' + item.name + '」？')) return;
        await api.remove(item.id);
      })));
    } else {
      actions.append(button('重启引擎', '', () => run(() => api.restartLocal())));
    }
    row.append(info, actions);
    list.append(row);
  }
}
async function refresh() {
  connections = await api.list();
  renderList();
}
async function run(action) {
  try {
    setMessage('执行中…', true);
    const completion = await action();
    await refresh();
    setMessage(typeof completion === 'string' ? completion : '完成', true);
  } catch (error) {
    setMessage(error && error.message ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : String(error), false);
  }
}
function setKind(kind) {
  activeKind = kind;
  byId('ssh-form').hidden = kind !== 'ssh';
  byId('https-form').hidden = kind !== 'https';
  byId('tab-ssh').className = kind === 'ssh' ? 'active' : '';
  byId('tab-https').className = kind === 'https' ? 'active' : '';
}
function bind() {
  byId('tab-ssh').addEventListener('click', () => setKind('ssh'));
  byId('tab-https').addEventListener('click', () => setKind('https'));
  byId('refresh').addEventListener('click', () => run(async () => {}));
  byId('save').addEventListener('click', () => run(() => api.save(collectInput(activeKind))));
  byId('test').addEventListener('click', () => run(async () => {
    const result = await api.test(collectInput(activeKind));
    return '连接测试成功，延迟 ' + result.latencyMs + 'ms';
  }));
  api.onStatesChanged((items) => {
    connections = items;
    renderList();
  });
}
bind();
setKind('ssh');
refresh().catch((error) => setMessage(error && error.message ? error.message : String(error), false));
`;

export function renderConnectionManagerPage(): string {
  const platformStyle = process.platform === "darwin"
    ? ".top{padding-left:60px}"
    : ".top{padding-right:130px;min-height:44px}";
  const styleHash = sha256Base64(style + platformStyle);
  const scriptHash = sha256Base64(script);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'sha256-${styleHash}'; connect-src 'none'; img-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tomia 连接管理器</title>
<style>${style}${platformStyle}</style>
</head>
<body>
<main>
  <div class="row top">
    <h1>连接管理器</h1>
    <button id="refresh">刷新</button>
  </div>
  <section class="panel">
    <h2>连接</h2>
    <div id="connections"></div>
  </section>
  <section class="panel">
    <div class="tabs">
      <button id="tab-ssh" type="button">SSH 隧道</button>
      <button id="tab-https" type="button">HTTPS 直连</button>
    </div>
    <div id="ssh-form">
      <input id="s-id" type="hidden">
      <div class="grid">
        <label>名称<input id="s-name" autocomplete="off" placeholder="公司服务器"></label>
        <label>主机<input id="s-host" autocomplete="off" placeholder="example.internal"></label>
        <label>用户（可选）<input id="s-user" autocomplete="off" placeholder="dev"></label>
        <label>SSH 端口<input id="s-port" inputmode="numeric" value="22"></label>
        <label class="wide">私钥路径（可选）<input id="s-identity" autocomplete="off" placeholder="~/.ssh/id_ed25519"></label>
        <label class="wide">远端项目目录（可选）<input id="s-project" autocomplete="off" placeholder="/home/dev/project"></label>
        <label>远端 Web 端口（可选）<input id="s-remote-port" inputmode="numeric" placeholder="自动探测"></label>
        <label>访问令牌（编辑时留空保留）<input id="s-token" type="password" autocomplete="off" placeholder="留空自动探测"></label>
      </div>
    </div>
    <div id="https-form" hidden>
      <input id="h-id" type="hidden">
      <div class="grid">
        <label>名称<input id="h-name" autocomplete="off" placeholder="团队网关"></label>
        <label>Base URL<input id="h-url" autocomplete="off" placeholder="https://tomia.example.com"></label>
        <label class="wide">访问令牌（编辑时留空保留）<input id="h-token" type="password" autocomplete="off"></label>
        <label class="check"><input id="h-insecure" type="checkbox"> 允许内网 HTTP（不推荐）</label>
      </div>
    </div>
    <div class="row form-actions">
      <button id="test">测试连接</button>
      <button id="save" class="primary">保存</button>
    </div>
    <div id="message" class="message"></div>
  </section>
</main>
<script>${script}</script>
</body>
</html>`;
}

function sha256Base64(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64");
}
