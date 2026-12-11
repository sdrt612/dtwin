/**
 * @twin/kernel — Sandbox 单机调试壳
 * ?debug=device&url=...  纯白展台 + 三点照明 + 轨道相机 + 按 meta 自动生成面板
 * ?debug=scene&url=...   在全部锚点渲染带坐标轴与朝向箭头的占位盒，校验锚点合法性
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { PluginType, DragMode, DragPhase, MsgType, Layers, envelope, normalizeDrag, denormalizeDrag } from '@twin/sdk';
import { runQualityGate } from './quality-gate.js';

export class Sandbox {
  /**
   * @param {object} o
   * @param {import('./kernel.js').Kernel} o.kernel
   * @param {HTMLElement} o.panel 侧栏容器
   * @param {HTMLElement} o.status 状态栏
   */
  constructor({ kernel, panel, status }) {
    this.kernel = kernel;
    this.panel = panel;
    this.status = status;
    this.mode = 'device';
    this.url = null;
    this.rec = null;
    this.controls = null;
    this._dragState = null;
    this._stateTimer = 0;
    this._logLines = [];
  }

  // ------------------------------------------------------------------
  // 展台环境
  // ------------------------------------------------------------------
  buildStage() {
    const k = this.kernel;
    const stage = new THREE.Group();
    stage.name = 'sandbox_stage';

    // 纯白展台（与底座一致的色调映射）
    const floorGeo = new THREE.CircleGeometry(6, 64);
    floorGeo.rotateX(-Math.PI / 2);
    const floorMat = new THREE.MeshStandardMaterial({ color: 0xc9ced6, roughness: 0.92, metalness: 0 });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.receiveShadow = true;
    floor.layers.set(Layers.STATIC);
    stage.add(floor);

    const grid = new THREE.GridHelper(12, 24, 0xb0b8c4, 0xdfe3e8);
    grid.position.y = 0.001;
    grid.layers.set(Layers.STATIC);
    stage.add(grid);

    // 三点照明（Sandbox 专属，不占场景插件配额）。
    // 强度按 ACES + 统一曝光校准，避免纯白展台过曝。
    const key = new THREE.DirectionalLight(0xffffff, 1.5);
    key.position.set(4, 6, 5);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.near = 0.5;
    key.shadow.camera.far = 30;
    const s = 6;
    key.shadow.camera.left = -s;
    key.shadow.camera.right = s;
    key.shadow.camera.top = s;
    key.shadow.camera.bottom = -s;
    key.shadow.bias = -0.0005;
    key.userData.kernelGranted = true;
    stage.add(key);

    const fill = new THREE.DirectionalLight(0xffffff, 0.45);
    fill.position.set(-5, 3, 3);
    fill.userData.kernelGranted = true;
    stage.add(fill);

    const rim = new THREE.DirectionalLight(0xffffff, 0.6);
    rim.position.set(0, 4, -6);
    rim.userData.kernelGranted = true;
    stage.add(rim);

    k.scene.background = new THREE.Color(0xdfe4ea);
    k.scene.environmentIntensity = 0.35;
    k._baseAmbient.intensity = 0.2;
    k.root.add(stage);
    this.stage = stage;
    this._stageDisposables = [floorGeo, floorMat, grid.geometry, grid.material];
  }

  ensureControls() {
    if (this.controls) return this.controls;
    this.controls = new OrbitControls(this.kernel.camera, this.kernel.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.target.set(0, 1, 0);
    this.controls.maxPolarAngle = Math.PI / 2 - 0.01;
    this.controls.minDistance = 0.6;
    this.controls.maxDistance = 30;
    this.controls.update();
    this._offFrame = this.kernel.onFrame(() => this.controls.update());
    return this.controls;
  }

  // ------------------------------------------------------------------
  // 设备调试模式
  // ------------------------------------------------------------------
  async runDevice(url) {
    const k = this.kernel;
    this.mode = 'device';
    this.url = url;
    this.setStatus('加载设备插件…');
    this.buildStage();
    this.ensureControls();

    try {
      this.rec = await k.mountPlugin({
        type: PluginType.DEVICE,
        id: 'sandbox_device',
        url,
        config: { id: 'sandbox_device', label: 'Sandbox Device', params: {} }
      });
    } catch (e) {
      this.setStatus(`❌ 加载失败：${e.message}`);
      k.createErrorBox('sandbox_device', e.message, [0, 0, 0], [0.8, 2, 0.8]);
      this.renderPanel();
      return;
    }

    // 默认用全局展台视角（看得全貌），面板里再切到设备自带 viewpoints
    this._fly(
      new THREE.Vector3(2.6, 2.1, 3.6),
      new THREE.Vector3(0, 1.0, 0),
      0
    );
    this.renderPanel();
    this.startStateMonitor();
    this.setStatus(`✅ 已挂载 ${this.rec.meta.label} v${this.rec.meta.version}`);
  }

  // ------------------------------------------------------------------
  // 场景调试模式
  // ------------------------------------------------------------------
  async runScene(url) {
    const k = this.kernel;
    this.mode = 'scene';
    this.url = url;
    this.setStatus('加载场景插件…');
    this.ensureControls();

    try {
      this.rec = await k.mountPlugin({
        type: PluginType.SCENE,
        id: 'sandbox_scene',
        url,
        config: {}
      });
    } catch (e) {
      this.setStatus(`❌ 加载失败：${e.message}`);
      this.renderPanel();
      return;
    }

    const slots = this.rec.instance.getSlots ? this.rec.instance.getSlots() : [];
    this.rec.slots = slots;
    const issues = [];
    const slotGroup = new THREE.Group();
    slotGroup.name = 'sandbox_slot_markers';

    const axisLen = 0.6;
    for (const s of slots) {
      const g = new THREE.Group();
      g.position.fromArray(s.position);
      if (s.quaternion) g.quaternion.fromArray(s.quaternion);

      // 坐标轴
      const axes = new THREE.AxesHelper(axisLen);
      axes.layers.set(Layers.STATIC);
      g.add(axes);

      // 朝向箭头（+Z 为设备正面）
      const arrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0.02, 0), 0.8, 0x00c2ff, 0.18, 0.1);
      arrow.layers.set(Layers.STATIC);
      g.add(arrow);

      // 占位盒（落地设备默认 0.8 × 2.0 × 0.8，原点在底面中心）
      const b = s.bounds || [0.8, 2.0, 0.8];
      const geo = new THREE.BoxGeometry(b[0], b[1], b[2]);
      geo.translate(0, b[1] / 2, 0);
      const edges = new THREE.EdgesGeometry(geo);
      const wire = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0xffb020 }));
      wire.layers.set(Layers.STATIC);
      g.add(wire);

      slotGroup.add(g);

      // 合法性校验
      if (!/^slot_/.test(s.slotId)) issues.push(`锚点命名不合规：${s.slotId}（应以 slot_ 开头）`);
      if (!Array.isArray(s.position) || s.position.length !== 3) issues.push(`${s.slotId} position 非法`);
      if (b[0] <= 0 || b[1] <= 0 || b[2] <= 0) issues.push(`${s.slotId} bounds 非法：${JSON.stringify(b)}`);
      if (s.position && Math.abs(s.position[1]) > 0.01 && s.mount !== 'wall') {
        issues.push(`${s.slotId} 落地锚点 y=${s.position[1]}，应为 0`);
      }
      // 2D 标签（Sandbox 属于内核，可直接使用 CSS2DObject）
      const tagEl = document.createElement('div');
      tagEl.className = 'twin-label twin-label--slot';
      tagEl.textContent = s.slotId;
      const tag = new CSS2DObject(tagEl);
      tag.position.set(0, b[1] + 0.15, 0);
      g.add(tag);
      (this._slotLabels ||= []).push({ tag, tagEl });
    }

    k.root.add(slotGroup);
    this.slotGroup = slotGroup;
    this.slotIssues = issues;

    this.renderPanel();
    this.setStatus(issues.length === 0
      ? `✅ 场景已挂载，${slots.length} 个锚点全部合规`
      : `⚠️ 场景已挂载，发现 ${issues.length} 项锚点问题`);
  }

  // ------------------------------------------------------------------
  // 面板渲染
  // ------------------------------------------------------------------
  renderPanel() {
    const p = this.panel;
    p.innerHTML = '';
    if (this.mode === 'device' && this.rec) this._renderDevicePanel(p);
    else if (this.mode === 'scene' && this.rec) this._renderScenePanel(p);
    else this._renderEmptyPanel(p);
  }

  _renderEmptyPanel(p) {
    p.appendChild(el('div', 'sb-empty', `
      <div class="sb-empty__title">Sandbox 未加载插件</div>
      <div class="sb-empty__desc">请在 URL 中提供 <code>?debug=device&url=...</code> 或 <code>?debug=scene&url=...</code></div>
    `));
  }

  _renderDevicePanel(p) {
    const m = this.rec.meta;
    const cap = m.capabilities || {};

    p.appendChild(el('div', 'sb-head', `
      <div class="sb-head__title">${escapeHtml(m.label)}</div>
      <div class="sb-head__meta">
        <span class="sb-tag">${escapeHtml(m.type)}</span>
        <span class="sb-tag">${escapeHtml(m.name)}@${escapeHtml(m.version)}</span>
        <span class="sb-tag sb-tag--dim">three ${escapeHtml(m.engineCompatibility?.three || '-')}</span>
        <span class="sb-tag sb-tag--dim">sdk ${escapeHtml(m.engineCompatibility?.sdk || '-')}</span>
      </div>
    `));

    // 视角切换
    const views = Object.entries(m.viewpoints || {});
    if (views.length) {
      p.appendChild(sectionTitle('视角锚点 viewpoints'));
      const row = el('div', 'sb-btnrow');
      for (const [name] of views) {
        const b = el('button', 'sb-btn', name);
        b.onclick = () => this.focusViewpoint(name, false);
        row.appendChild(b);
      }
      p.appendChild(row);
    }

    // 动作触发
    const actions = cap.actions || [];
    if (actions.length) {
      p.appendChild(sectionTitle('动作端口 actions'));
      for (const a of actions) {
        const wrap = el('div', 'sb-action');
        wrap.appendChild(el('div', 'sb-action__label', escapeHtml(a.label || a.id)));
        const row = el('div', 'sb-btnrow');
        const params = a.params || {};
        const paramKeys = Object.keys(params);
        const state = {};
        for (const k of paramKeys) state[k] = params[k].default ?? (params[k].type === 'enum' ? params[k].values?.[0] : false);

        for (const k of paramKeys) {
          const spec = params[k];
          if (spec.type === 'enum') {
            for (const v of spec.values) {
              const b = el('button', 'sb-btn sb-btn--sm', `${k}=${v}`);
              b.onclick = () => {
                state[k] = v;
                this.execAction(a.id, { ...state });
                row.querySelectorAll('.sb-btn--sm').forEach((x) => x.classList.remove('is-active'));
                b.classList.add('is-active');
              };
              row.appendChild(b);
            }
          } else if (spec.type === 'boolean') {
            const b = el('button', 'sb-btn sb-btn--sm', `${k}=${state[k] ? 'true' : 'false'}`);
            b.onclick = () => {
              state[k] = !state[k];
              b.textContent = `${k}=${state[k]}`;
              this.execAction(a.id, { ...state });
            };
            row.appendChild(b);
          }
        }
        if (paramKeys.length === 0) {
          const b = el('button', 'sb-btn', '执行');
          b.onclick = () => this.execAction(a.id, {});
          row.appendChild(b);
        }
        const bInstant = el('button', 'sb-btn sb-btn--ghost', 'instant');
        bInstant.title = '跳过过渡动画直接落到目标姿态';
        bInstant.onclick = () => this.execAction(a.id, { ...state }, true);
        row.appendChild(bInstant);
        wrap.appendChild(row);
        p.appendChild(wrap);
      }
    }

    // 连续拖拽滑块
    const dragParts = (cap.parts || []).filter((x) => x.drag);
    if (dragParts.length) {
      p.appendChild(sectionTitle('连续拖拽部件 drag parts'));
      for (const part of dragParts) {
        const wrap = el('div', 'sb-action');
        wrap.appendChild(el('div', 'sb-action__label',
          `${escapeHtml(part.label || part.id)} <span class="sb-dim">${part.drag.mode} ${part.drag.axis || ''} [${part.drag.range.join(' ~ ')}]</span>`));
        const input = document.createElement('input');
        input.type = 'range';
        input.min = '0';
        input.max = '1000';
        input.value = '0';
        input.className = 'sb-slider';
        const val = el('span', 'sb-slider__val', '0.000');
        input.oninput = () => {
          const norm = Number(input.value) / 1000;
          val.textContent = norm.toFixed(3);
          this.kernel.bus.publish({
            type: MsgType.INTERACT_DRAG,
            source: 'sandbox',
            payload: {
              deviceId: this.rec.id,
              partId: part.id,
              value: norm,
              phase: DragPhase.MOVE,
              physical: denormalizeDrag(norm, part.drag.range)
            }
          });
        };
        const row = el('div', 'sb-sliderrow');
        row.appendChild(input);
        row.appendChild(val);
        wrap.appendChild(row);
        p.appendChild(wrap);
      }
    }

    // 点击部件
    const clickParts = (cap.parts || []).filter((x) => (x.events || []).includes('click'));
    if (clickParts.length) {
      p.appendChild(sectionTitle('可点击部件 parts'));
      const row = el('div', 'sb-btnrow');
      for (const part of clickParts) {
        const b = el('button', 'sb-btn sb-btn--sm', part.label || part.id);
        b.onclick = () => this.kernel.bus.publish({
          type: MsgType.INTERACT_CLICK,
          source: 'sandbox',
          payload: { deviceId: this.rec.id, partId: part.id }
        });
        row.appendChild(b);
      }
      p.appendChild(row);
    }

    // 状态监视
    p.appendChild(sectionTitle('实时状态监视 states'));
    this.stateBox = el('div', 'sb-state', '<div class="sb-dim">等待 device.stateChanged…</div>');
    p.appendChild(this.stateBox);

    // 端口
    if ((m.sockets || []).length) {
      p.appendChild(sectionTitle('连接端口 sockets'));
      const ul = el('div', 'sb-sockets');
      for (const s of m.sockets) {
        ul.appendChild(el('div', 'sb-socket', `<b>${escapeHtml(s.id)}</b> ${escapeHtml(s.label || '')} <span class="sb-dim">[${s.position.join(', ')}]</span>`));
      }
      p.appendChild(ul);
    }

    // Quality Gate
    p.appendChild(sectionTitle('Quality Gate 准入体检'));
    const qgBtn = el('button', 'sb-btn sb-btn--primary', '▶ 一键体检');
    qgBtn.onclick = () => this.runGate();
    p.appendChild(qgBtn);
    this.gateBox = el('div', 'sb-gate');
    p.appendChild(this.gateBox);
  }

  _renderScenePanel(p) {
    const m = this.rec.meta;
    const slots = this.rec.slots || [];
    p.appendChild(el('div', 'sb-head', `
      <div class="sb-head__title">${escapeHtml(m.label)}</div>
      <div class="sb-head__meta">
        <span class="sb-tag">scene</span>
        <span class="sb-tag">${escapeHtml(m.name)}@${escapeHtml(m.version)}</span>
      </div>
    `));

    p.appendChild(sectionTitle(`锚点槽位 slots（${slots.length}）`));
    const list = el('div', 'sb-sockets');
    for (const s of slots) {
      list.appendChild(el('div', 'sb-socket',
        `<b>${escapeHtml(s.slotId)}</b> <span class="sb-dim">pos [${s.position.map((v) => v.toFixed(2)).join(', ')}]</span>`));
    }
    p.appendChild(list);

    p.appendChild(sectionTitle('锚点合法性校验'));
    const issues = this.slotIssues || [];
    p.appendChild(el('div', issues.length ? 'sb-gate sb-gate--fail' : 'sb-gate sb-gate--ok',
      issues.length
        ? issues.map((i) => `<div>❌ ${escapeHtml(i)}</div>`).join('')
        : '<div>✅ 全部锚点命名、位置与包围盒合法</div>'));

    p.appendChild(sectionTitle('Quality Gate 准入体检'));
    const qgBtn = el('button', 'sb-btn sb-btn--primary', '▶ 一键体检');
    qgBtn.onclick = () => this.runGate();
    p.appendChild(qgBtn);
    this.gateBox = el('div', 'sb-gate');
    p.appendChild(this.gateBox);
  }

  // ------------------------------------------------------------------
  // 行为
  // ------------------------------------------------------------------
  execAction(actionId, params, instant = false) {
    if (!this.rec) return;
    const env = envelope({
      type: MsgType.DEVICE_EXEC,
      source: 'sandbox',
      target: `device:${this.rec.id}`,
      cmdId: `sb_${actionId}_${Date.now().toString(36)}`,
      payload: { deviceId: this.rec.id, action: actionId, params, instant }
    });
    this.kernel.dispatchCommand(env);
    this.log(`→ ${actionId} ${JSON.stringify(params)}${instant ? ' (instant)' : ''}`);
  }

  focusViewpoint(name, instant = false) {
    if (!this.rec) return;
    const vp = this.rec.meta.viewpoints?.[name];
    if (!vp) return;
    const g = this.rec.group;
    g.updateWorldMatrix(true, false);
    const pos = new THREE.Vector3().fromArray(vp.position).applyMatrix4(g.matrixWorld);
    const tgt = new THREE.Vector3().fromArray(vp.target).applyMatrix4(g.matrixWorld);
    const cam = this.kernel.camera;
    if (instant || !this.controls) {
      cam.position.copy(pos);
      if (this.controls) {
        this.controls.target.copy(tgt);
        this.controls.update();
      } else {
        cam.lookAt(tgt);
      }
      return;
    }
    this._fly(pos, tgt, 0.6);
  }

  _fly(pos, tgt, duration) {
    const cam = this.kernel.camera;
    if (duration <= 0.02) {
      cam.position.copy(pos);
      if (this.controls) {
        this.controls.target.copy(tgt);
        this.controls.update();
      } else {
        cam.lookAt(tgt);
      }
      return;
    }
    const from = cam.position.clone();
    const fromT = this.controls ? this.controls.target.clone() : new THREE.Vector3();
    let t = 0;
    const off = this.kernel.onFrame((dt) => {
      t += dt / duration;
      const k = Math.min(t, 1);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      cam.position.lerpVectors(from, pos, e);
      if (this.controls) {
        this.controls.target.lerpVectors(fromT, tgt, e);
        this.controls.update();
      } else {
        cam.lookAt(tgt);
      }
      if (k >= 1) off();
    });
  }

  startStateMonitor() {
    this._offBus = this.kernel.bus.on(MsgType.DEVICE_STATE_CHANGED, (env) => {
      if (!this.stateBox) return;
      const st = env.payload?.states || {};
      this.stateBox.innerHTML = Object.entries(st)
        .map(([k, v]) => `<div class="sb-state__row"><span>${escapeHtml(k)}</span><b>${escapeHtml(String(v))}</b></div>`)
        .join('');
      if (env.payload?.cmdId) {
        this.stateBox.insertAdjacentHTML('beforeend',
          `<div class="sb-dim">cmdId ${escapeHtml(env.payload.cmdId)} · seq ${env.seq ?? '-'}</div>`);
      }
    });
  }

  async runGate() {
    if (!this.gateBox) return;
    const box = this.gateBox;
    box.innerHTML = '<div class="sb-dim">体检中…（含 150 帧 update 采样与显存泄漏测试）</div>';
    const lines = [];
    const meta = this.rec.meta;
    const url = this.url;

    // 先卸载当前实例，体检自己负责完整挂载→动作→卸载闭环
    const id = this.rec.id;
    const type = this.rec.type;
    await this.kernel.unmountPlugin(type, id);
    this.rec = null;

    const result = await runQualityGate({
      kernel: this.kernel,
      meta,
      onLine: (l) => { lines.push(l); box.innerHTML = lines.map((x) => `<div>${escapeHtml(x)}</div>`).join(''); },
      mountFn: () => this.kernel.mountPlugin({
        type,
        id,
        url,
        config: { id, label: meta.label, params: {} }
      })
    });

    // 重新挂载，恢复可交互状态
    this.rec = await this.kernel.mountPlugin({
      type,
      id,
      url,
      config: { id, label: meta.label, params: {} }
    });
    if (this.mode === 'scene') {
      this.rec.slots = this.rec.instance.getSlots ? this.rec.instance.getSlots() : [];
    }

    const head = result.pass
      ? '<div class="sb-gate__head sb-gate__head--ok">✅ 体检通过，可发布入库</div>'
      : `<div class="sb-gate__head sb-gate__head--fail">❌ ${result.checks.filter((c) => !c.pass && c.level !== 'warn').length} 项硬指标未通过</div>`;
    box.innerHTML = head + lines.map((x) => `<div>${escapeHtml(x)}</div>`).join('');
    this.log(result.pass ? 'Quality Gate 通过' : 'Quality Gate 未通过');
    this.lastGate = result;
  }

  setStatus(text) {
    if (this.status) this.status.textContent = text;
  }

  log(line) {
    this._logLines.push(`[${new Date().toLocaleTimeString()}] ${line}`);
    if (this._logLines.length > 200) this._logLines.shift();
  }
}

// ---- 小工具 ----
function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
}

function sectionTitle(text) {
  return el('div', 'sb-section', escapeHtml(text));
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

export { normalizeDrag, DragMode };
