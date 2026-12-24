import { createHash } from "node:crypto";

const style = `
:root{color-scheme:light dark;--bg:#FFFFFF;--panel:#FFFFFF;--panel-alt:#F4F4F5;--text:#111113;--text-secondary:#3F3F46;--muted:#71717A;--line:#E8E8EC;--line-strong:#D4D4DA;--accent:#111113;--accent-text:#FFFFFF;--hover:rgba(17,17,19,.05);--danger:#B8323A;--danger-soft:rgba(184,50,58,.09);--ok:#1D7A4C;--input:#F4F4F5}
@media (prefers-color-scheme:dark){:root{--bg:#111113;--panel:#17171A;--panel-alt:#1F1F23;--text:#ECECEF;--text-secondary:#A1A1AA;--muted:#7C7C86;--line:#242429;--line-strong:#34343B;--accent:#F4F4F5;--accent-text:#111113;--hover:rgba(255,255,255,.06);--danger:#D9797F;--danger-soft:rgba(217,121,127,.11);--ok:#5CB388;--input:#1F1F23}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:13px/1.5 "Inter",-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;-webkit-font-smoothing:antialiased}main{max-width:780px;margin:0 auto;padding:22px 24px}h1{font-size:18px;font-weight:600;letter-spacing:-.01em;margin:0}h2{font-size:12px;font-weight:500;color:var(--muted);margin:0 0 8px}.row{display:flex;gap:8px;align-items:center}.top{justify-content:space-between;margin-bottom:20px;-webkit-app-region:drag;min-height:32px}.top button,.top input{-webkit-app-region:no-drag}.panel{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-bottom:16px}.conn,.host-item{display:grid;grid-template-columns:1fr auto;gap:12px;align-items:center;padding:12px 0;border-top:1px solid var(--line)}.conn:first-child,.host-item:first-child{border-top:0;padding-top:2px}.conn:last-child,.host-item:last-child{padding-bottom:2px}.name{font-weight:550;color:var(--text)}.meta,.status{color:var(--muted);font-size:12px;margin-top:2px}.status.connected,.badge-ok{color:var(--ok)}.status.error{color:var(--danger)}button{border:1px solid var(--line);border-radius:8px;background:var(--panel);color:var(--text-secondary);padding:5px 11px;height:30px;font:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background .14s,border-color .14s,color .14s}button:hover{background:var(--hover);border-color:var(--line-strong);color:var(--text)}button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-text)}button.primary:hover{opacity:.9;background:var(--accent);color:var(--accent-text)}button.danger{color:var(--danger);border-color:color-mix(in srgb,var(--danger) 35%,transparent)}button.danger:hover{background:var(--danger-soft);color:var(--danger)}button:disabled{opacity:.45;cursor:default}.actions{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.wide{grid-column:1/-1}label{display:grid;gap:5px;color:var(--text-secondary);font-size:12px;font-weight:500}input,textarea{background:var(--input);border:1px solid var(--line);border-radius:8px;color:var(--text);font:inherit;font-size:13px;padding:7px 10px;height:34px;width:100%;transition:border-color .14s,background .14s}input:focus,textarea:focus{outline:none;border-color:var(--line-strong);background:var(--panel)}input[type=checkbox]{width:auto;height:auto}.check{display:flex;align-items:center;gap:7px;margin-top:8px;font-weight:400}.form-actions{margin-top:16px;padding-top:12px;border-top:1px solid var(--line);justify-content:flex-end}.message{min-height:18px;margin-top:10px;font-size:12px}.message.error{color:var(--danger)}.message.ok{color:var(--ok)}.tabs{display:inline-flex;gap:2px;padding:3px;border-radius:9px;background:var(--panel-alt);border:1px solid var(--line);margin-bottom:14px}.tabs button{border:0;background:transparent;height:26px;padding:0 12px;border-radius:6px;color:var(--muted)}.tabs button:hover{color:var(--text);background:transparent}.tabs button.active{background:var(--panel);color:var(--text);box-shadow:0 1px 2px rgba(0,0,0,.08)}.discover-box{border:1px dashed var(--line-strong);background:var(--panel-alt);border-radius:10px;padding:12px 14px;margin-bottom:14px}.discover-head{justify-content:space-between;margin-bottom:6px}.mono{font-family:"JetBrains Mono","SF Mono",ui-monospace,Menlo,monospace;font-size:11px}
`;

const script = String.raw`
const api = window.tomiaManager;
let connections = [];
let activeKind = 'lan';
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
function collectLanInput() {
  return {
    pairUri: byId('l-uri').value.trim() || undefined,
    name: byId('l-name').value.trim() || undefined,
    host: byId('l-host').value.trim() || undefined,
    port: byId('l-port').value.trim() ? Number(byId('l-port').value.trim()) : 19480,
    certFingerprint: byId('l-fp').value.trim() || undefined,
    code: byId('l-code').value.trim() || undefined,
  };
}
function fillForm(item) {
  if (item.kind === 'local') return;
  if (item.kind === 'lan') {
    setKind('lan');
    const detail = item.detail || '';
    const idx = detail.lastIndexOf(':');
    byId('l-uri').value = '';
    byId('l-name').value = item.name || '';
    byId('l-host').value = idx > 0 ? detail.slice(0, idx) : detail;
    byId('l-port').value = idx > 0 ? detail.slice(idx + 1) : '19480';
    byId('l-fp').value = item.certFingerprint || '';
    byId('l-code').value = '';
    setMessage('如需重新配对，请在对方电脑生成 6 位配对码后填入下方', true);
    return;
  }
  setKind(item.kind === 'https' ? 'https' : 'ssh');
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
function renderDiscovered(hosts) {
  const box = byId('lan-discovered');
  box.textContent = '';
  if (!hosts || hosts.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'meta';
    empty.textContent = '未发现开启局域网共享的 Tomia 主机。请确认对方已在「设置 → 局域网控制」开启共享，或直接粘贴配对串。';
    box.append(empty);
    return;
  }
  for (const h of hosts) {
    const row = document.createElement('div');
    row.className = 'host-item';
    const info = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'name';
    title.textContent = h.displayName + (h.pairingActive ? ' · 等待配对' : '');
    const meta = document.createElement('div');
    meta.className = 'meta mono';
    meta.textContent = h.host + ':' + h.port + ' · 指纹 ' + h.certFingerprint.slice(0, 12) + '…';
    info.append(title, meta);
    const actions = document.createElement('div');
    actions.className = 'actions';
    if (h.pairedConnectionId) {
      actions.append(button('打开已配对', 'primary', () => run(() => api.open(h.pairedConnectionId, false))));
    } else {
      actions.append(button('选择配对', '', () => {
        byId('l-uri').value = '';
        byId('l-name').value = h.displayName;
        byId('l-host').value = h.host;
        byId('l-port').value = String(h.port);
        byId('l-fp').value = h.certFingerprint;
        byId('l-code').focus();
        setMessage('已填入主机信息，请输入对方屏幕上的 6 位配对码后点击「配对并保存」', true);
      }));
    }
    row.append(info, actions);
    box.append(row);
  }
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
    name.textContent = item.name + ' · ' + item.kind.toUpperCase();
    const meta = document.createElement('div');
    meta.className = 'meta';
    const routeHint = item.kind === 'lan' && Array.isArray(item.routes) && item.routes.length > 1 ? ' · ' + item.routes.length + ' 条路由' : '';
    meta.textContent = (item.detail || item.id) + routeHint;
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
  byId('lan-form').hidden = kind !== 'lan';
  byId('ssh-form').hidden = kind !== 'ssh';
  byId('https-form').hidden = kind !== 'https';
  byId('tab-lan').className = kind === 'lan' ? 'active' : '';
  byId('tab-ssh').className = kind === 'ssh' ? 'active' : '';
  byId('tab-https').className = kind === 'https' ? 'active' : '';
  byId('test').hidden = kind === 'lan';
  byId('save').textContent = kind === 'lan' ? '配对并保存' : '保存';
}
function bind() {
  byId('tab-lan').addEventListener('click', () => setKind('lan'));
  byId('tab-ssh').addEventListener('click', () => setKind('ssh'));
  byId('tab-https').addEventListener('click', () => setKind('https'));
  byId('refresh').addEventListener('click', () => run(async () => {}));
  byId('lan-scan').addEventListener('click', () => run(async () => {
    const hosts = await api.scanLan();
    renderDiscovered(hosts);
    return '扫描完成，发现 ' + hosts.length + ' 台主机';
  }));
  byId('save').addEventListener('click', () => run(async () => {
    if (activeKind === 'lan') {
      const saved = await api.pairLan(collectLanInput());
      byId('l-code').value = '';
      byId('l-uri').value = '';
      return '配对成功：' + saved.name;
    }
    await api.save(collectInput(activeKind));
    return '已保存';
  }));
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
setKind('lan');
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
      <button id="tab-lan" type="button">局域网配对</button>
      <button id="tab-ssh" type="button">SSH 隧道</button>
      <button id="tab-https" type="button">HTTPS 直连</button>
    </div>
    <div id="lan-form">
      <div class="discover-box">
        <div class="row discover-head">
          <span class="meta">自动发现同局域网主机</span>
          <button id="lan-scan" type="button">扫描局域网</button>
        </div>
        <div id="lan-discovered" class="meta">点击「扫描局域网」查找在线 Tomia 主机，或直接粘贴配对串。</div>
      </div>
      <div class="grid">
        <label class="wide">紧凑配对串（可选，粘贴后可忽略下方主机/指纹/配对码）<input id="l-uri" autocomplete="off" placeholder="tomia-lan://192.168.1.50:19480?code=123456&fp=..."></label>
        <label>名称（可选）<input id="l-name" autocomplete="off" placeholder="办公室 Mac Studio"></label>
        <label>6 位配对码<input id="l-code" inputmode="numeric" autocomplete="off" placeholder="123-456"></label>
        <label>主机 IP / 域名<input id="l-host" autocomplete="off" placeholder="192.168.1.50"></label>
        <label>端口<input id="l-port" inputmode="numeric" value="19480"></label>
        <label class="wide">TLS 证书指纹（SHA-256，扫码/扫描自动填入）<input id="l-fp" class="mono" autocomplete="off" placeholder="64 位十六进制指纹"></label>
      </div>
    </div>
    <div id="ssh-form" hidden>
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
