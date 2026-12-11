/**
 * Twin Assembler — 3D 可视化装配台
 *
 * 职责：
 *   1. 加载场景插件，在 3D 视图渲染锚点占位
 *   2. 从资产目录拖出设备，移近 slot 时自动磁吸对齐坐标与朝向
 *   3. 拖设备 socket 到另一设备 socket 建立连线（绑定 Connector 插件）
 *   4. 配置设备 id 与初始参数
 *   5. 导出 manifest.json（纯数据，与运行时彻底解耦）
 *
 * 编排层红线：装配台只操作插件声明的 slot / sockets / params，
 * 不暴露任何底层 3D 操作。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { Layers } from '@twin/sdk';

const params = new URLSearchParams(location.search);
const REGISTRY = params.get('registry') || 'http://127.0.0.1:38910';
const SCENE_BASE = params.get('scene') || 'http://127.0.0.1:38901';
const DEVICE_BASE = params.get('device') || 'http://127.0.0.1:38902';
const CONNECTOR_BASE = params.get('connector') || 'http://127.0.0.1:38906';
const KERNEL = params.get('kernel') || 'http://127.0.0.1:38900';

const $ = (id) => document.getElementById(id);

// 磁吸参数
const SNAP_RADIUS = 1.2; // 米：设备中心与锚点距离小于此值即磁吸
const PLACEMENT_Y = 0;

const state = {
  assets: [],
  scene: null,          // { name, version, url, slots: [...] }
  devices: [],          // [{ uid, assetName, version, url, meta, id, slotId, params, group, socketObjs }]
  connectors: [],       // [{ uid, assetName, version, url, id, from, to, params }]
  selected: null,       // { kind: 'device'|'connector', uid }
  showSockets: true,
  dragging: null,       // 正在拖拽的资产
  idSeq: 0
};

const nextUid = (p) => `${p}_${Date.now().toString(36)}_${(state.idSeq++).toString(36)}`;

// ---------------------------------------------------------------------------
// 渲染器
// ---------------------------------------------------------------------------
let renderer, scene, camera, controls, labelRenderer;
const slotMarkers = new Map(); // slotId -> { group, box, label }

function initRenderer() {
  const wrap = $('stage');
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(wrap.clientWidth, wrap.clientHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = true;
  wrap.appendChild(renderer.domElement);

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b0e13);

  camera = new THREE.PerspectiveCamera(50, wrap.clientWidth / wrap.clientHeight, 0.05, 200);
  camera.position.set(0, 6, 9);
  camera.layers.enableAll();

  const hemi = new THREE.HemisphereLight(0xffffff, 0x30363d, 0.9);
  scene.add(hemi);
  const dir = new THREE.DirectionalLight(0xffffff, 1.8);
  dir.position.set(5, 8, 6);
  dir.castShadow = true;
  dir.shadow.mapSize.set(2048, 2048);
  scene.add(dir);

  // 地面网格
  const grid = new THREE.GridHelper(20, 40, 0x30363d, 0x21262d);
  grid.position.y = 0.001;
  scene.add(grid);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.target.set(0, 1, 0);
  controls.maxPolarAngle = Math.PI / 2 - 0.02;
  controls.update();

  labelRenderer = new CSS2DRenderer();
  labelRenderer.setSize(wrap.clientWidth, wrap.clientHeight);
  labelRenderer.domElement.style.position = 'absolute';
  labelRenderer.domElement.style.top = '0';
  labelRenderer.domElement.style.left = '0';
  labelRenderer.domElement.style.pointerEvents = 'none';
  wrap.appendChild(labelRenderer.domElement);

  window.addEventListener('resize', onResize);
  animate();
}

function onResize() {
  const wrap = $('stage');
  renderer.setSize(wrap.clientWidth, wrap.clientHeight);
  labelRenderer.setSize(wrap.clientWidth, wrap.clientHeight);
  camera.aspect = wrap.clientWidth / wrap.clientHeight;
  camera.updateProjectionMatrix();
}

function animate() {
  requestAnimationFrame(animate);
  controls.update();
  renderer.render(scene, camera);
  labelRenderer.render(scene, camera);
}

// ---------------------------------------------------------------------------
// 资产目录
// ---------------------------------------------------------------------------
async function loadAssets() {
  try {
    const r = await fetch(`${REGISTRY}/assets`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    state.assets = data.assets || [];
    setStatus(`✅ 资产中心已连接：${state.assets.length} 个资产`);
  } catch (e) {
    setStatus(`⚠️ 资产中心不可用（${e.message}），使用内置兜底清单`);
    state.assets = FALLBACK_ASSETS;
  }
  renderAssetLists();
}

const FALLBACK_ASSETS = [
  {
    type: 'scene', name: 'power-room', latest: '1.0.0', label: '10kV 配电室',
    versions: [{ version: '1.0.0', url: `${SCENE_BASE}/power-room/v1/index.js`, compatibility: { ok: true }, meta: {} }]
  },
  {
    type: 'device', name: 'hv-cabinet', latest: '1.0.0', label: '10kV 高压开关柜',
    versions: [{ version: '1.0.0', url: `${DEVICE_BASE}/hv-cabinet/v1/index.js`, compatibility: { ok: true }, meta: {} }]
  },
  {
    type: 'connector', name: 'bus-flow', latest: '1.0.0', label: '母线电流流动',
    versions: [{ version: '1.0.0', url: `${CONNECTOR_BASE}/bus-flow/v1/index.js`, compatibility: { ok: true }, meta: {} }]
  }
];

function renderAssetLists() {
  const byType = (t) => state.assets.filter((a) => a.type === t);

  // 场景：点击切换
  const sceneList = $('scene-list');
  sceneList.innerHTML = '';
  for (const a of byType('scene')) {
    const el = document.createElement('div');
    el.className = `asset asset--scene${state.scene?.name === a.name ? ' is-active' : ''}`;
    el.innerHTML = `
      <div class="asset__name">${escapeHtml(a.label || a.name)}<span class="asset__ver">v${escapeHtml(a.latest)}</span></div>
      <div class="asset__meta">${escapeHtml(a.name)}</div>`;
    el.onclick = () => loadScene(a);
    sceneList.appendChild(el);
  }

  // 设备 / 连线：可拖拽
  for (const [listId, type] of [['device-list', 'device'], ['connector-list', 'connector']]) {
    const list = $(listId);
    list.innerHTML = '';
    for (const a of byType(type)) {
      const v = a.versions.find((x) => x.version === a.latest) || a.versions[0];
      const compat = v?.compatibility?.ok !== false;
      const caps = type === 'device'
        ? [
            ...(a.capabilities?.parts || []).map((p) => ({ t: p.id, ok: true })),
            ...(a.sockets || []).map((s) => ({ t: `⚡${s.id}`, ok: true }))
          ]
        : (a.capabilities?.actions || []).map((x) => ({ t: x.id, ok: true }));

      const el = document.createElement('div');
      el.className = `asset asset--${type}`;
      el.draggable = true;
      el.innerHTML = `
        <div class="asset__name">${escapeHtml(a.label || a.name)}<span class="asset__ver">v${escapeHtml(a.latest)}</span></div>
        <div class="asset__meta">${escapeHtml(a.name)}</div>
        <div class="asset__caps">
          <span class="cap ${compat ? 'cap--ok' : 'cap--bad'}">${compat ? '兼容' : '不兼容'}</span>
          ${caps.slice(0, 6).map((c) => `<span class="cap">${escapeHtml(c.t)}</span>`).join('')}
        </div>`;
      el.ondragstart = (e) => {
        e.dataTransfer.setData('twin/asset', JSON.stringify({ type, name: a.name, version: a.latest }));
      };
      list.appendChild(el);
    }
  }
}

// ---------------------------------------------------------------------------
// 场景加载与锚点可视化
// ---------------------------------------------------------------------------
async function loadScene(asset) {
  const v = asset.versions.find((x) => x.version === asset.latest) || asset.versions[0];
  setStatus(`⏳ 加载场景 ${asset.name}…`);
  try {
    const mod = await import(v.url);
    if (!mod.meta || !mod.createPlugin) throw new Error('场景插件缺少 meta / createPlugin');

    // 清掉旧场景
    if (state.scene?.group) {
      scene.remove(state.scene.group);
      try { state.scene.instance.unmount(); } catch (e) { /* noop */ }
    }
    for (const m of slotMarkers.values()) {
      scene.remove(m.group);
      m.label?.removeFromParent();
    }
    slotMarkers.clear();

    const group = new THREE.Group();
    group.name = 'asm_scene';
    scene.add(group);

    // 场景插件需要 ctx；装配台提供最小可用上下文
    const ctx = {
      THREE,
      group,
      scene,
      camera,
      canvas: renderer.domElement,
      bus: { on: () => () => {}, off: () => {}, emit: () => {}, publish: () => {}, clear: () => {} },
      loaders: {},
      lighting: { request: () => ({ ok: true }), release: () => {} },
      layers: Layers,
      log: (lv, m) => { if (lv === 'error') console.warn('[scene]', m); },
      ui: { createAnchorLabel: () => ({ setHTML() {}, setText() {}, setVisible() {}, dispose() {} }) }
    };
    const instance = mod.createPlugin();
    await instance.mount(ctx, { params: { lighting: 'normal' } });

    const slots = instance.getSlots ? instance.getSlots() : [];
    state.scene = { name: asset.name, version: v.version, url: v.url, slots, group, instance };

    buildSlotMarkers(slots);
    renderAssetLists();
    renderManifest();
    fitView();
    setStatus(`✅ 场景「${asset.label || asset.name}」已加载，${slots.length} 个锚点可磁吸`);
  } catch (e) {
    setStatus(`❌ 场景加载失败：${e.message}`);
  }
}

/** 在锚点处渲染占位盒 + 坐标轴 + 朝向箭头 + 标签 */
function buildSlotMarkers(slots) {
  for (const s of slots) {
    const g = new THREE.Group();
    g.position.fromArray(s.position);
    if (s.quaternion) g.quaternion.fromArray(s.quaternion);

    const b = s.bounds || [0.8, 2.0, 0.8];
    const geo = new THREE.BoxGeometry(b[0], b[1], b[2]);
    geo.translate(0, b[1] / 2, 0);
    const edges = new THREE.EdgesGeometry(geo);
    const wire = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0xffb020 }));
    wire.layers.set(Layers.STATIC);
    g.add(wire);

    const axes = new THREE.AxesHelper(0.5);
    axes.layers.set(Layers.STATIC);
    g.add(axes);

    // 朝向箭头（+Z 为设备正面）
    const arrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0.02, 0), 0.7, 0x58a6ff, 0.16, 0.09);
    arrow.layers.set(Layers.STATIC);
    g.add(arrow);

    const el = document.createElement('div');
    el.className = 'asm-label asm-label--slot';
    el.textContent = s.slotId;
    const label = new CSS2DObject(el);
    label.position.set(0, b[1] + 0.15, 0);
    g.add(label);

    scene.add(g);
    slotMarkers.set(s.slotId, { group: g, wire, label, el, bounds: b });
  }
}

function setSlotOccupied(slotId, occupied) {
  const m = slotMarkers.get(slotId);
  if (!m) return;
  m.wire.material.color.setHex(occupied ? 0x3fb950 : 0xffb020);
  m.el.className = `asm-label ${occupied ? 'asm-label--occupied' : 'asm-label--slot'}`;
  m.el.textContent = occupied ? `${slotId} ✓` : slotId;
}

// ---------------------------------------------------------------------------
// 设备放置与磁吸
// ---------------------------------------------------------------------------
async function placeDevice(assetName, version) {
  const asset = state.assets.find((a) => a.type === 'device' && a.name === assetName);
  if (!asset) return;
  const v = asset.versions.find((x) => x.version === version) || asset.versions[0];
  if (v.compatibility && !v.compatibility.ok) {
    setStatus(`❌ ${assetName}@${version} 与当前内核不兼容：${v.compatibility.reasons.join('; ')}`);
    return;
  }

  const uid = nextUid('dev');
  const devId = `${assetName.replace(/-/g, '_')}_${String(state.devices.length + 1).padStart(2, '0')}`;

  // 临时放在空位，等用户拖到锚点
  const group = new THREE.Group();
  group.name = `asm_dev_${uid}`;
  scene.add(group);

  const dev = {
    uid, assetName, version: v.version, url: v.url,
    meta: v.meta || {}, id: devId, slotId: null, params: {},
    group, socketObjs: [], bounds: [0.8, 2.0, 0.8]
  };

  // 尝试加载真实模型；失败则用占位盒（保证装配台在插件不可用时仍可用）
  try {
    const mod = await import(v.url);
    dev.meta = mod.meta || dev.meta;
    const instance = mod.createPlugin();
    const ctx = {
      THREE, group, scene, camera, canvas: renderer.domElement,
      bus: { on: () => () => {}, off: () => {}, emit: () => {}, publish: () => {}, clear: () => {} },
      loaders: {}, lighting: { request: () => ({ ok: true }), release: () => {} },
      layers: Layers, log: () => {},
      ui: { createAnchorLabel: () => ({ setHTML() {}, setText() {}, setVisible() {}, dispose() {} }) }
    };
    await instance.mount(ctx, { id: devId, params: {} });
    dev.instance = instance;
  } catch (e) {
    // 占位盒兜底
    const geo = new THREE.BoxGeometry(0.8, 2.0, 0.8);
    geo.translate(0, 1.0, 0);
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x4a6fa5, roughness: 0.5, metalness: 0.4 }));
    mesh.castShadow = true;
    group.add(mesh);
    dev.placeholder = true;
  }

  // 设备标签
  const el = document.createElement('div');
  el.className = 'asm-label asm-label--dev';
  el.textContent = devId;
  const label = new CSS2DObject(el);
  label.position.set(0, 2.25, 0);
  group.add(label);
  dev.labelEl = el;

  buildSocketMarkers(dev);
  state.devices.push(dev);
  renderManifest();
  renderConnList();
  select({ kind: 'device', uid });
  return dev;
}

/** 在设备上渲染 socket 标记（可拖拽连线） */
function buildSocketMarkers(dev) {
  for (const s of dev.meta.sockets || []) {
    const g = new THREE.SphereGeometry(0.06, 16, 12);
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: 0xffd23f, emissive: 0xffd23f, emissiveIntensity: 0.8 }));
    m.position.fromArray(s.position);
    m.userData = { socket: s.id, devUid: dev.uid };
    m.visible = state.showSockets;
    dev.group.add(m);
    dev.socketObjs.push(m);
  }
}

function setSocketsVisible(v) {
  state.showSockets = v;
  for (const d of state.devices) for (const s of d.socketObjs) s.visible = v;
  $('btn-sockets').classList.toggle('is-on', v);
}

/** 找到离给定世界坐标最近的空闲锚点 */
function findNearestSlot(pos, radius = SNAP_RADIUS) {
  let best = null;
  let bestD = Infinity;
  for (const s of state.scene?.slots || []) {
    const occupied = state.devices.some((d) => d.slotId === s.slotId && d !== state.dragging?.dev);
    if (occupied) continue;
    const dx = s.position[0] - pos.x;
    const dz = s.position[2] - pos.z;
    const d = Math.hypot(dx, dz);
    if (d < bestD && d < radius) { bestD = d; best = s; }
  }
  return best;
}

/** 磁吸：把设备对齐到锚点的坐标与朝向 */
function snapToSlot(dev, slot) {
  // 释放旧锚点
  if (dev.slotId && dev.slotId !== slot.slotId) setSlotOccupied(dev.slotId, false);
  dev.slotId = slot.slotId;
  dev.group.position.fromArray(slot.position);
  if (slot.quaternion) dev.group.quaternion.fromArray(slot.quaternion);
  setSlotOccupied(slot.slotId, true);
}

function unsnap(dev) {
  if (dev.slotId) setSlotOccupied(dev.slotId, false);
  dev.slotId = null;
}

function removeDevice(uid) {
  const i = state.devices.findIndex((d) => d.uid === uid);
  if (i < 0) return;
  const dev = state.devices[i];
  unsnap(dev);
  scene.remove(dev.group);
  try { dev.instance?.unmount(); } catch (e) { /* noop */ }
  // 连带删除引用该设备的连线
  state.connectors = state.connectors.filter((c) => {
    const [fd] = String(c.from).split(':');
    const [td] = String(c.to).split(':');
    return fd !== dev.id && td !== dev.id;
  });
  state.devices.splice(i, 1);
  if (state.selected?.uid === uid) state.selected = null;
  renderAll();
}

// ---------------------------------------------------------------------------
// 连线
// ---------------------------------------------------------------------------
function addConnector(assetName, version, from, to) {
  const asset = state.assets.find((a) => a.type === 'connector' && a.name === assetName)
    || state.assets.find((a) => a.type === 'connector');
  if (!asset) { setStatus('❌ 没有可用的连线资产'); return; }
  const v = asset.versions.find((x) => x.version === version) || asset.versions[0];

  // 去重
  if (state.connectors.some((c) => c.from === from && c.to === to)) {
    setStatus('⚠️ 这两个端口已经连线');
    return;
  }
  const uid = nextUid('conn');
  state.connectors.push({
    uid, assetName: asset.name, version: v.version, url: v.url,
    id: `conn_${String(state.connectors.length + 1).padStart(2, '0')}`,
    from, to, params: {}
  });
  renderManifest();
  renderConnList();
  setStatus(`✅ 已连线 ${from} → ${to}`);
}

function removeConnector(uid) {
  state.connectors = state.connectors.filter((c) => c.uid !== uid);
  if (state.selected?.uid === uid) state.selected = null;
  renderManifest();
  renderConnList();
}

// ---------------------------------------------------------------------------
// 导出 manifest
// ---------------------------------------------------------------------------
function buildManifest() {
  const m = {
    name: `装配清单（${state.scene?.name || '未选场景'}）`,
    version: '1.0.0'
  };
  if (state.scene) {
    m.scene = { id: state.scene.name, url: state.scene.url, config: { params: { lighting: 'normal' } } };
  }
  m.devices = state.devices.map((d) => {
    const e = { id: d.id, url: d.url };
    if (d.slotId) e.slotId = d.slotId;
    if (Object.keys(d.params).length) e.params = d.params;
    return e;
  });
  if (state.connectors.length) {
    m.connectors = state.connectors.map((c) => ({
      id: c.id, url: c.url, from: c.from, to: c.to,
      ...(Object.keys(c.params).length ? { params: c.params } : {})
    }));
  }
  m.interaction = {
    id: 'pc-orbit',
    url: 'http://127.0.0.1:38903/pc-orbit/v1/index.js',
    config: { camera: { position: [0, 3.4, 7.6], target: [0, 1.1, 0] } }
  };
  m.logic = { url: 'ws://127.0.0.1:38904/ws' };
  return m;
}

function renderManifest() {
  $('manifest-view').textContent = JSON.stringify(buildManifest(), null, 2);
}

function exportManifest() {
  const m = buildManifest();
  if (!m.scene) { setStatus('❌ 请先选择场景'); return; }
  if (m.devices.length === 0) { setStatus('❌ 请至少放置一台设备'); return; }
  const unplaced = state.devices.filter((d) => !d.slotId);
  if (unplaced.length) {
    setStatus(`⚠️ 有 ${unplaced.length} 台设备未磁吸到锚点：${unplaced.map((d) => d.id).join(', ')}`);
  }
  const blob = new Blob([JSON.stringify(m, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.scene.name}.manifest.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  setStatus(unplaced.length ? `⚠️ 已导出，但 ${unplaced.length} 台设备未磁吸` : '✅ 已导出 manifest.json');
}

/** 在运行时验证这份 manifest（写入 manifests 目录后用内核加载） */
async function verifyRun() {
  const m = buildManifest();
  if (!m.scene || m.devices.length === 0) { setStatus('❌ 请先选择场景并放置设备'); return; }
  setStatus('⏳ 正在运行时验证…');
  try {
    const r = await fetch(`${KERNEL}/../assembler-save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(m)
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    window.open(`${KERNEL}/?manifest=./manifests/${data.file}`, '_blank');
    setStatus(`✅ 已保存并打开运行时验证：${data.file}`);
  } catch (e) {
    // 内核没有保存端点时，退化为仅导出
    exportManifest();
    setStatus(`⚠️ 运行时验证不可用（${e.message}），已改为导出 manifest`);
  }
}

// ---------------------------------------------------------------------------
// 选中与属性
// ---------------------------------------------------------------------------
function select(sel) {
  state.selected = sel;
  renderInspector();
  // 高亮
  for (const d of state.devices) {
    const on = sel?.kind === 'device' && sel.uid === d.uid;
    d.group.traverse((o) => {
      if (o.isMesh && o.material?.emissive && !o.userData.socket) {
        o.material.emissive.setHex(on ? 0x1f4f8f : 0x000000);
      }
    });
    d.labelEl.style.borderColor = on ? '#58a6ff' : '';
  }
}

function renderInspector() {
  const body = $('insp-body');
  if (!state.selected) {
    body.innerHTML = '<div class="insp__empty">在 3D 视图或下方列表中选中一个设备</div>';
    return;
  }

  if (state.selected.kind === 'connector') {
    const c = state.connectors.find((x) => x.uid === state.selected.uid);
    if (!c) { body.innerHTML = '<div class="insp__empty">连线已删除</div>'; return; }
    body.innerHTML = `
      <div class="kv"><span>连线 id</span><b>${escapeHtml(c.id)}</b></div>
      <div class="kv"><span>插件</span><b>${escapeHtml(c.assetName)}@${escapeHtml(c.version)}</b></div>
      <div class="kv"><span>从</span><b>${escapeHtml(c.from)}</b></div>
      <div class="kv"><span>到</span><b>${escapeHtml(c.to)}</b></div>
      <div class="field" style="margin-top:8px">
        <label>参数（JSON）</label>
        <textarea data-key="params">${escapeHtml(JSON.stringify(c.params, null, 2))}</textarea>
      </div>
      <button class="btn-danger" data-act="del">删除这条连线</button>`;
    body.querySelector('textarea').onchange = (e) => {
      try { c.params = JSON.parse(e.target.value || '{}'); renderManifest(); }
      catch (err) { e.target.style.borderColor = 'var(--err)'; }
    };
    body.querySelector('[data-act="del"]').onclick = () => removeConnector(c.uid);
    return;
  }

  const d = state.devices.find((x) => x.uid === state.selected.uid);
  if (!d) { body.innerHTML = '<div class="insp__empty">设备已删除</div>'; return; }

  const slots = state.scene?.slots || [];
  const states = d.meta.capabilities?.states || {};

  body.innerHTML = `
    <div class="kv"><span>资产</span><b>${escapeHtml(d.assetName)}@${escapeHtml(d.version)}</b></div>
    <div class="field" style="margin-top:8px">
      <label>设备 id（manifest 里的唯一标识）</label>
      <input type="text" data-key="id" value="${escapeHtml(d.id)}" />
    </div>
    <div class="field">
      <label>锚点 slotId（留空则自由摆放）</label>
      <select data-key="slotId">
        <option value="">— 未磁吸 —</option>
        ${slots.map((s) => {
          const taken = state.devices.some((x) => x.slotId === s.slotId && x !== d);
          return `<option value="${escapeHtml(s.slotId)}"${s.slotId === d.slotId ? ' selected' : ''}${taken ? ' disabled' : ''}>${escapeHtml(s.slotId)}${taken ? '（已占用）' : ''}</option>`;
        }).join('')}
      </select>
    </div>
    <div class="field">
      <label>初始参数（JSON，对应 meta.capabilities.states）</label>
      <textarea data-key="params">${escapeHtml(JSON.stringify(d.params, null, 2))}</textarea>
      <div class="field__hint">可用状态：${escapeHtml(Object.keys(states).join(', ') || '无')}</div>
    </div>
    <button class="btn-danger" data-act="del">从场景移除</button>`;

  body.querySelector('[data-key="id"]').onchange = (e) => {
    const v = e.target.value.trim();
    if (!v) { e.target.value = d.id; return; }
    if (state.devices.some((x) => x !== d && x.id === v)) {
      setStatus(`❌ 设备 id 重复：${v}`);
      e.target.value = d.id;
      return;
    }
    d.id = v;
    d.labelEl.textContent = v;
    renderAll();
  };
  body.querySelector('[data-key="slotId"]').onchange = (e) => {
    const slotId = e.target.value;
    if (!slotId) { unsnap(d); }
    else {
      const s = slots.find((x) => x.slotId === slotId);
      if (s) snapToSlot(d, s);
    }
    renderAll();
  };
  body.querySelector('[data-key="params"]').onchange = (e) => {
    try { d.params = JSON.parse(e.target.value || '{}'); e.target.style.borderColor = ''; renderManifest(); }
    catch (err) { e.target.style.borderColor = 'var(--err)'; }
  };
  body.querySelector('[data-act="del"]').onclick = () => removeDevice(d.uid);
}

function renderConnList() {
  const el = $('conn-list');
  if (state.connectors.length === 0) {
    el.innerHTML = '<div class="insp__empty">拖设备端口到另一设备端口建立连线</div>';
    return;
  }
  el.innerHTML = state.connectors.map((c) => `
    <div class="conn-row">
      <span>${escapeHtml(c.id)}: ${escapeHtml(c.from)} → ${escapeHtml(c.to)}</span>
      <button data-uid="${c.uid}" title="删除">×</button>
    </div>`).join('');
  el.querySelectorAll('button').forEach((b) => {
    b.onclick = () => removeConnector(b.dataset.uid);
  });
}

function renderAll() {
  renderManifest();
  renderInspector();
  renderConnList();
}

// ---------------------------------------------------------------------------
// 视图与交互
// ---------------------------------------------------------------------------
function fitView() {
  const box = new THREE.Box3();
  if (state.scene?.group) box.expandByObject(state.scene.group);
  for (const d of state.devices) box.expandByObject(d.group);
  if (box.isEmpty()) { controls.target.set(0, 1, 0); camera.position.set(0, 6, 9); controls.update(); return; }
  const c = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const r = Math.max(size.x, size.y, size.z) * 0.9 + 1.5;
  controls.target.copy(c);
  camera.position.set(c.x + r * 0.7, c.y + r * 0.6, c.z + r * 1.0);
  controls.update();
}

/** 屏幕坐标 → 地面（y=PLACEMENT_Y）交点 */
function screenToGround(clientX, clientY) {
  const rect = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    -((clientY - rect.top) / rect.height) * 2 + 1
  );
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, camera);
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -PLACEMENT_Y);
  const hit = new THREE.Vector3();
  return ray.ray.intersectPlane(plane, hit);
}

/** 拾取设备或 socket */
function pick(clientX, clientY) {
  const rect = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    -((clientY - rect.top) / rect.height) * 2 + 1
  );
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, camera);
  ray.layers.enableAll();
  const targets = [];
  for (const d of state.devices) {
    if (state.showSockets) targets.push(...d.socketObjs);
    targets.push(d.group);
  }
  const hits = ray.intersectObjects(targets, true);
  for (const h of hits) {
    let o = h.object;
    while (o) {
      if (o.userData?.socket) {
        const dev = state.devices.find((x) => x.uid === o.userData.devUid);
        return { kind: 'socket', dev, socketId: o.userData.socket };
      }
      const dev = state.devices.find((x) => x.group === o);
      if (dev) return { kind: 'device', dev };
      o = o.parent;
    }
  }
  return null;
}

function bindEvents() {
  const wrap = $('stage');

  // 拖放资产入场
  wrap.ondragover = (e) => e.preventDefault();
  wrap.ondrop = async (e) => {
    e.preventDefault();
    const raw = e.dataTransfer.getData('twin/asset');
    if (!raw) return;
    const { type, name, version } = JSON.parse(raw);
    const p = screenToGround(e.clientX, e.clientY);
    if (type === 'device') {
      const dev = await placeDevice(name, version);
      if (!dev) return;
      if (p) {
        dev.group.position.set(p.x, PLACEMENT_Y, p.z);
        const slot = findNearestSlot(dev.group.position);
        if (slot) {
          snapToSlot(dev, slot);
          setStatus(`✅ 已磁吸到 ${slot.slotId}`);
        }
      }
      renderAll();
    } else if (type === 'connector') {
      setStatus('💡 连线资产需通过「拖设备端口到另一设备端口」使用');
    }
  };

  // 画布内拖拽设备 / 从端口拉线
  let drag = null;
  renderer.domElement.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const hit = pick(e.clientX, e.clientY);
    if (!hit) { select(null); return; }

    if (hit.kind === 'socket') {
      drag = { kind: 'wire', fromDev: hit.dev, fromSocket: hit.socketId };
      controls.enabled = false;
      showWirePreview(e.clientX, e.clientY);
      return;
    }

    select({ kind: 'device', uid: hit.dev.uid });
    // 已在锚点上的设备：拖动时先释放锚点，允许重新摆放
    drag = { kind: 'device', dev: hit.dev, startPos: hit.dev.group.position.clone(), offset: new THREE.Vector3().subVectors(hit.dev.group.position, screenToGround(e.clientX, e.clientY) || hit.dev.group.position) };
    controls.enabled = false;
  });

  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (drag.kind === 'device') {
      const p = screenToGround(e.clientX, e.clientY);
      if (!p) return;
      drag.dev.group.position.set(p.x + drag.offset.x, PLACEMENT_Y, p.z + drag.offset.z);
      // 实时磁吸预览
      const slot = findNearestSlot(drag.dev.group.position);
      const tip = $('snap-tip');
      if (slot) {
        tip.hidden = false;
        tip.textContent = `🧲 磁吸到 ${slot.slotId}`;
        // 预吸附
        drag.dev.group.position.fromArray(slot.position);
        if (slot.quaternion) drag.dev.group.quaternion.fromArray(slot.quaternion);
      } else {
        tip.hidden = true;
      }
      drag.pendingSlot = slot;
    } else if (drag.kind === 'wire') {
      showWirePreview(e.clientX, e.clientY);
    }
  });

  window.addEventListener('pointerup', (e) => {
    if (!drag) return;
    if (drag.kind === 'device') {
      $('snap-tip').hidden = true;
      if (drag.pendingSlot) {
        snapToSlot(drag.dev, drag.pendingSlot);
        setStatus(`✅ ${drag.dev.id} 已磁吸到 ${drag.pendingSlot.slotId}`);
      } else {
        unsnap(drag.dev);
      }
      renderAll();
    } else if (drag.kind === 'wire') {
      clearWirePreview();
      const hit = pick(e.clientX, e.clientY);
      if (hit?.kind === 'socket' && !(hit.dev === drag.fromDev && hit.socketId === drag.fromSocket)) {
        addConnector(null, null, `${drag.fromDev.id}:${drag.fromSocket}`, `${hit.dev.id}:${hit.socketId}`);
      }
    }
    drag = null;
    controls.enabled = true;
  });

  window.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected) {
      e.preventDefault();
      if (state.selected.kind === 'device') removeDevice(state.selected.uid);
      else removeConnector(state.selected.uid);
    }
    if (e.key === 'f' || e.key === 'F') fitView();
  });

  $('btn-fit').onclick = fitView;
  $('btn-export').onclick = exportManifest;
  $('btn-run').onclick = verifyRun;
  $('btn-sockets').onclick = () => setSocketsVisible(!state.showSockets);
  $('btn-scene').onclick = () => {
    const scenes = state.assets.filter((a) => a.type === 'scene');
    const i = scenes.findIndex((a) => a.name === state.scene?.name);
    const next = scenes[(i + 1) % scenes.length];
    if (next) loadScene(next);
  };
  $('btn-clear').onclick = () => {
    for (const d of [...state.devices]) removeDevice(d.uid);
    state.connectors = [];
    renderAll();
    setStatus('已清空设备与连线');
  };
}

let wireEl = null;
function showWirePreview(x, y) {
  if (!wireEl) {
    wireEl = document.createElement('div');
    wireEl.style.cssText = 'position:fixed;pointer-events:none;border-top:2px dashed #ffd23f;z-index:99;transform-origin:0 0';
    document.body.appendChild(wireEl);
  }
  const rect = renderer.domElement.getBoundingClientRect();
  const sx = x - rect.left;
  const sy = y - rect.top;
  const len = Math.hypot(sx, sy);
  wireEl.style.left = `${rect.left}px`;
  wireEl.style.top = `${rect.top}px`;
  wireEl.style.width = `${len}px`;
  wireEl.style.transform = `rotate(${Math.atan2(sy, sx)}rad)`;
}
function clearWirePreview() {
  wireEl?.remove();
  wireEl = null;
}

function setStatus(t) { $('tb-status').textContent = t; }
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
window.__asm = { state, loadScene, placeDevice, addConnector, buildManifest, exportManifest, snapToSlot, findNearestSlot, select };

initRenderer();
bindEvents();
await loadAssets();

// 默认加载第一个场景
const firstScene = state.assets.find((a) => a.type === 'scene');
if (firstScene) await loadScene(firstScene);
