/**
 * @twin/kernel — 宿主入口
 * 解析 URL 参数，分流「运行时模式」与「Sandbox 调试模式」。
 */

import { Kernel, RUNTIME, KERNEL_VERSION } from './kernel.js';
import { Assembler } from './assembler.js';
import { Sandbox } from './sandbox.js';
import { MsgType } from '@twin/sdk';

const params = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);

function remapManifestPorts(manifest, portBase) {
  const offset = portBase - 38900;
  const rewrite = (value) => {
    if (typeof value !== 'string') return value;
    try {
      const url = new URL(value);
      const oldPort = Number(url.port);
      if (url.hostname === '127.0.0.1' && oldPort >= 38900 && oldPort <= 38911) {
        url.port = String(oldPort + offset);
      }
      return url.href;
    } catch {
      return value;
    }
  };

  if (manifest.scene) manifest.scene.url = rewrite(manifest.scene.url);
  for (const device of manifest.devices || []) device.url = rewrite(device.url);
  for (const connector of manifest.connectors || []) connector.url = rewrite(connector.url);
  if (manifest.interaction) manifest.interaction.url = rewrite(manifest.interaction.url);
  if (manifest.logic) manifest.logic.url = rewrite(manifest.logic.url);
  return manifest;
}

const stageEl = $('stage');
const statusEl = $('topbar-status');
const statsEl = $('topbar-stats');
const modeEl = $('topbar-mode');

const logs = [];
function pushLog(level, msg) {
  const line = { t: new Date().toLocaleTimeString(), level, msg };
  logs.push(line);
  if (logs.length > 300) logs.shift();
  renderLogs();
  if (level === 'error') console.error(`[twin] ${msg}`);
}

function renderLogs() {
  const pane = $('pane-log');
  if (!pane) return;
  const atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 40;
  pane.innerHTML = logs.slice(-120).map((l) =>
    `<div class="log log--${l.level}"><span class="log__t">${l.t}</span>${escapeHtml(l.msg)}</div>`
  ).join('');
  if (atBottom) pane.scrollTop = pane.scrollHeight;
}

const kernel = new Kernel(stageEl, {
  bloom: params.get('bloom') !== '0',
  shadows: params.get('shadows') !== '0',
  onLog: (level, msg) => pushLog(level, msg)
});

window.__twin = { kernel, RUNTIME, KERNEL_VERSION };

// ---------------------------------------------------------------------
// 顶部栏与面板
// ---------------------------------------------------------------------
$('btn-panel').onclick = () => $('sidepanel').classList.toggle('is-collapsed');
document.querySelectorAll('.sp-tab').forEach((tab) => {
  tab.onclick = () => {
    document.querySelectorAll('.sp-tab').forEach((t) => t.classList.remove('is-active'));
    document.querySelectorAll('.sp-pane').forEach((p) => p.classList.remove('is-active'));
    tab.classList.add('is-active');
    document.querySelector(`.sp-pane[data-pane="${tab.dataset.tab}"]`).classList.add('is-active');
  };
});

let lastStatsAt = 0;
kernel.onFrame((dt, elapsed) => {
  if (elapsed - lastStatsAt < 0.4) return;
  lastStatsAt = elapsed;
  const s = kernel.getRenderStats();
  statsEl.innerHTML = `
    <span><b>${s.fps.toFixed(0)}</b> FPS</span>
    <span><b>${s.calls}</b> calls</span>
    <span><b>${(s.triangles / 1000).toFixed(1)}k</b> tris</span>
    <span><b>${s.geometries}</b> geo</span>
    <span><b>${s.textures}</b> tex</span>`;
  renderInfoPane(s);
  renderDevicesPane();
});

function renderInfoPane(s) {
  const pane = $('pane-info');
  if (!pane || !pane.classList.contains('is-active')) return;
  const upd = kernel.getUpdateStats();
  const rows = Object.entries(upd).map(([k, v]) =>
    `<tr><td>${escapeHtml(k)}</td><td>${v.avg.toFixed(3)}</td><td>${v.max.toFixed(3)}</td></tr>`).join('');
  pane.innerHTML = `
    <div class="kv"><span>three</span><b>${RUNTIME.three}</b></div>
    <div class="kv"><span>sdk</span><b>${RUNTIME.sdk}</b></div>
    <div class="kv"><span>kernel</span><b>${RUNTIME.kernel}</b></div>
    <div class="kv"><span>FPS</span><b>${s.fps.toFixed(1)}</b></div>
    <div class="kv"><span>DrawCall</span><b>${s.calls}</b></div>
    <div class="kv"><span>三角面</span><b>${s.triangles.toLocaleString()}</b></div>
    <div class="kv"><span>geometries</span><b>${s.geometries}</b></div>
    <div class="kv"><span>textures</span><b>${s.textures}</b></div>
    <div class="kv"><span>shader programs</span><b>${s.programs}</b></div>
    <div class="kv"><span>动态光源配额</span><b>${kernel.lighting.used}/${kernel.lighting.max}</b></div>
    <h4>update(dt) 耗时 (ms)</h4>
    <table class="tbl"><thead><tr><th>plugin</th><th>avg</th><th>max</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderDevicesPane() {
  const pane = $('pane-devices');
  if (!pane || !pane.classList.contains('is-active')) return;
  const cards = [];
  for (const rec of kernel.plugins.values()) {
    const m = rec.meta;
    cards.push(`
      <div class="dev">
        <div class="dev__head">
          <b>${escapeHtml(m.label || m.name)}</b>
          <span class="sb-tag">${escapeHtml(rec.type)}</span>
          <span class="sb-tag sb-tag--dim">v${escapeHtml(m.version)}</span>
        </div>
        <div class="dev__id">${escapeHtml(rec.key)} · seq ${rec.seq}${rec.errors.length ? ` · <span class="dev__err">${rec.errors.length} 错误</span>` : ''}</div>
        <div class="dev__acts">
          <button class="sb-btn sb-btn--sm" data-act="reload" data-type="${rec.type}" data-id="${rec.id}" data-url="${escapeHtml(rec.url)}">重载</button>
          ${rec.type === 'device' ? `<button class="sb-btn sb-btn--sm" data-act="unmount" data-type="${rec.type}" data-id="${rec.id}">卸载</button>` : ''}
        </div>
      </div>`);
  }
  pane.innerHTML = cards.length ? cards.join('') : '<div class="sb-dim">无已挂载插件</div>';
  pane.querySelectorAll('[data-act]').forEach((b) => {
    b.onclick = async () => {
      const { act, type, id, url } = b.dataset;
      try {
        if (act === 'reload') await kernel.hotSwapPlugin({ type, id, url, config: assembler.manifest?.devices?.find((d) => d.id === id) || {} });
        if (act === 'unmount') await kernel.unmountPlugin(type, id);
        pushLog('info', `${act} ${type}:${id} 完成`);
      } catch (e) {
        pushLog('error', `${act} ${type}:${id} 失败：${e.message}`);
      }
    };
  });
}

// ---------------------------------------------------------------------
// 分流：Sandbox / Runtime
// ---------------------------------------------------------------------
let assembler = null;

async function boot() {
  kernel.start();

  const debug = params.get('debug');
  if (debug) return bootSandbox(debug);

  const manifestUrl = params.get('manifest') || './manifests/mvp.manifest.json';
  modeEl.textContent = 'runtime';
  statusEl.textContent = `加载装配清单 ${manifestUrl}…`;

  let manifest;
  try {
    const res = await fetch(manifestUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    manifest = await res.json();
    const portBase = Number(params.get('portBase') || 38900);
    if (Number.isInteger(portBase) && portBase >= 1200 && portBase <= 1289) {
      remapManifestPorts(manifest, portBase);
    }
  } catch (e) {
    statusEl.textContent = `❌ 无法读取 manifest：${e.message}`;
    pushLog('error', `manifest 读取失败：${e.message}`);
    return;
  }

  assembler = new Assembler(kernel, {
    onProgress: ({ phase, total, done, message }) => {
      statusEl.textContent = `[${done}/${total}] ${message || phase}`;
    }
  });
  window.__twin.assembler = assembler;

  await assembler.assemble(manifest);

  // URL 参数：热替换某设备（验证版本升级与不兼容拦截）
  const swap = params.get('swap');
  if (swap) {
    const [deviceId, url] = swap.split(':');
    const r = await assembler.hotSwapDevice(deviceId, { url: url.replace(/^\/*/, '') });
    pushLog(r.ok ? 'info' : 'error', r.ok ? `热替换 ${deviceId} → ${url} 成功` : `热替换 ${deviceId} 失败：${r.reason}`);
  }

  // 监听逻辑服务连接状态
  kernel.bus.on('kernel.gatewayStatus', (env) => {
    const { connected, reason } = env.payload;
    const btn = $('btn-gateway');
    btn.textContent = connected ? '断开逻辑' : '重连逻辑';
    btn.dataset.connected = connected ? '1' : '0';
    statusEl.textContent = connected ? '🟢 逻辑服务已连接' : `🔴 逻辑服务断开（${reason}）`;
    pushLog(connected ? 'info' : 'warn', `gateway ${reason}`);
  });

  kernel.bus.on(MsgType.SYSTEM_SYNC_SNAPSHOT, (env) => {
    pushLog('info', `收到全量快照：${Object.keys(env.payload?.devices || {}).length} 台设备，instant=${env.payload?.instant}`);
  });

  // 逻辑服务下发指令时在事件面板留痕
  kernel.bus.on('*', (env) => {
    if (env.source !== 'logic') return;
    const p = env.payload || {};
    pushLog('info', `← ${env.type} ${p.deviceId || p.connectorId || ''} ${p.action || ''} seq=${env.seq ?? '-'}`);
  });

  $('btn-gateway').onclick = () => {
    const g = kernel.gateway;
    if (!g) { pushLog('warn', '无逻辑服务配置'); return; }
    if (g.connected) g.disconnect();
    else g.reconnect();
  };

  statusEl.textContent = `✅ 装配完成：${kernel.plugins.size} 个插件`;
}

async function bootSandbox(mode) {
  modeEl.textContent = `sandbox:${mode}`;
  document.body.classList.add('is-sandbox');
  $('sidepanel').hidden = true;
  const panel = $('sandbox-panel');
  const status = $('sandbox-status');
  panel.hidden = false;
  status.hidden = false;

  const url = params.get('url');
  if (!url) {
    status.textContent = '❌ 缺少 url 参数';
    panel.innerHTML = '<div class="sb-empty"><div class="sb-empty__title">缺少 url 参数</div><div class="sb-empty__desc">示例：<code>?debug=device&amp;url=../../plugins/device/hv-cabinet/v1/index.js</code></div></div>';
    return;
  }

  const sandbox = new Sandbox({ kernel, panel, status });
  window.__twin.sandbox = sandbox;
  statusEl.textContent = `Sandbox ${mode} 模式`;

  if (mode === 'scene') await sandbox.runScene(url);
  else await sandbox.runDevice(url);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

boot().catch((e) => {
  statusEl.textContent = `❌ 启动失败：${e.message}`;
  pushLog('error', `boot: ${e.message}\n${e.stack}`);
});
