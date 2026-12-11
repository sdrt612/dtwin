/**
 * 设备插件：10kV 高压开关柜
 * 严格边界：不写 Raycaster、不私加实时光源、不直接碰 DOM、不调用其他设备、不做业务裁决。
 *
 * 资源策略：
 *   - 静态 Geometry / 不变材质：模块级缓存 + 引用计数，批量实例共享，末实例卸载时释放
 *   - 会变色的指示灯材质、动态 Canvas 仪表贴图：实例级克隆，操作一台不影响其他台
 */

import * as THREE from 'three';
import { MsgType, Layers, tagInteractive, DEVICE_ORIGIN } from '@twin/sdk';

export const meta = {
  type: 'device',
  name: 'hv-cabinet',
  version: '1.0.0',
  label: '10kV 高压开关柜',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  // 标准观察视角锚点（相对设备局部坐标系，原点=底面几何中心）
  viewpoints: {
    front: { position: [0, 1.25, 2.7], target: [0, 1.05, 0] },
    panel: { position: [0, 1.9, 1.15], target: [0, 1.86, 0.4] },
    breaker: { position: [0.25, 0.85, 1.35], target: [0, 0.72, 0.4] },
    knob: { position: [-0.3, 0.42, 0.95], target: [-0.22, 0.3, 0.4] },
    top: { position: [0, 2.9, 1.2], target: [0, 2.0, 0] }
  },
  // 跨设备连接端口（Connector 插件挂载母线/电缆用）
  sockets: [
    { id: 'bus_in', label: '母线进线口', position: [-0.2, 2.0, 0] },
    { id: 'bus_out', label: '母线出线口', position: [0.2, 2.0, 0] }
  ],
  capabilities: {
    // 对外输出的交互触发端口（Flow 节点输出口）
    parts: [
      { id: 'door_front', label: '前柜门', events: ['click'] },
      { id: 'breaker_main', label: '主断路器把手', events: ['click'] },
      {
        id: 'voltage_knob',
        label: '调压旋钮',
        events: ['drag'],
        // 连续交互约束：交互插件据此把屏幕拖拽投影为 0..1 归一化值
        drag: { mode: 'rotate', axis: 'z', range: [0, 270] }
      }
    ],
    // 对外暴露的控制动作端口（Flow 节点输入口）
    actions: [
      { id: 'setBreaker', label: '分合闸控制', params: { closed: { type: 'boolean', default: true } } },
      { id: 'setDoor', label: '柜门开合', params: { open: { type: 'boolean', default: false } } },
      { id: 'setAlarm', label: '告警灯状态', params: { level: { type: 'enum', values: ['normal', 'warn', 'fault'] } } },
      { id: 'setVoltage', label: '母线电压设定', params: { value: { type: 'number', default: 10, unit: 'kV' } } },
      { id: 'setEnergized', label: '带电状态', params: { energized: { type: 'boolean', default: true } } }
    ],
    // 对外同步的状态属性（Flow 条件判断与面板绑定）
    states: {
      doorOpen: { type: 'boolean', label: '柜门状态' },
      breakerClosed: { type: 'boolean', label: '合闸状态' },
      voltage: { type: 'number', unit: 'kV', label: '母线电压' },
      alarm: { type: 'string', label: '告警等级' },
      energized: { type: 'boolean', label: '带电' }
    },
    // 仅 Sandbox 本地回环使用的提示；运行时逻辑服务不得读取
    loopback: {
      door_front: { action: 'setDoor', params: { open: 'toggle' } },
      breaker_main: { action: 'setBreaker', params: { closed: 'toggle' } },
      voltage_knob: { action: 'setVoltage', params: { value: '$drag' } }
    }
  }
};

// ---------------------------------------------------------------------------
// 模块级共享资源（引用计数，末实例卸载时释放，保证显存增量归零）
// ---------------------------------------------------------------------------
const GEO = new Map();
const GEO_REF = new Map();
const MAT = new Map();
const MAT_REF = new Map();

function acquire(map, refMap, key, factory) {
  let v = map.get(key);
  if (!v) { v = factory(); map.set(key, v); }
  refMap.set(key, (refMap.get(key) || 0) + 1);
  return v;
}

function release(map, refMap, key) {
  const n = (refMap.get(key) || 0) - 1;
  if (n > 0) { refMap.set(key, n); return; }
  const v = map.get(key);
  if (v && typeof v.dispose === 'function') v.dispose();
  map.delete(key);
  refMap.delete(key);
}

const geo = (key, factory) => acquire(GEO, GEO_REF, key, factory);
const mat = (key, factory) => acquire(MAT, MAT_REF, key, factory);
const relGeo = (key) => release(GEO, GEO_REF, key);
const relMat = (key) => release(MAT, MAT_REF, key);

// 柜体尺寸（米）。原点 = 底面几何中心，正面朝 +Z。
const W = 0.8, H = 2.0, D = 0.8;
const FRONT = D / 2;

// 动画参数
const DOOR_OPEN_ANGLE = -THREE.MathUtils.degToRad(105);
const BREAKER_OPEN_ANGLE = THREE.MathUtils.degToRad(55);
const KNOB_RANGE = [0, 270];
const VOLTAGE_RANGE = [0, 12]; // kV

const ALARM_COLORS = {
  normal: { color: 0x22ff66, intensity: 1.6 },
  warn: { color: 0xffb020, intensity: 2.6 },
  fault: { color: 0xff2d2d, intensity: 3.4 }
};

// ---------------------------------------------------------------------------

export function createPlugin() {
  let ctx = null;
  let group = null;
  let deviceId = 'unknown';

  // 实例级资源（卸载时必须全部释放）
  const owned = { geos: [], mats: [], textures: [], labels: [], timers: [] };
  const shared = { geos: [], mats: [] };

  // 节点引用
  let doorPivot = null;
  let breakerPivot = null;
  let knobPivot = null;
  let lampMat = null;
  let ledMat = null;
  let meter = null; // { canvas, ctx2d, texture, material, dirty }
  let statusLabel = null;
  let bodyMat = null; // 实例级：失电时整体压暗

  // 权威表现态（由逻辑服务下发，这里只做表现）
  const state = {
    doorOpen: false,
    breakerClosed: true,
    voltage: 10,
    alarm: 'normal',
    energized: true
  };

  // 动画当前值
  const anim = {
    door: 0, doorTarget: 0,
    breaker: 0, breakerTarget: 0,
    knob: 0, knobTarget: 0,
    blink: 0
  };

  let pendingCmds = []; // 等待动画收敛后回执的 cmdId
  let lastSeq = -1;
  let settleTimer = 0;

  // 预分配临时对象（update 中禁止 new，避免 GC 抖动）
  const _tmpColor = new THREE.Color();
  const _tmpColor2 = new THREE.Color();

  const trackGeo = (k, f) => { shared.geos.push(k); return geo(k, f); };
  const trackMat = (k, f) => { shared.mats.push(k); return mat(k, f); };

  // -------------------------------------------------------------------------
  // 建模
  // -------------------------------------------------------------------------
  function build() {
    // ---- 共享几何体 ----
    const plinthGeo = trackGeo('plinth', () => new THREE.BoxGeometry(W, 0.1, D));
    const bodyGeo = trackGeo('body', () => {
      const g = new THREE.BoxGeometry(W, H - 0.1, D);
      g.translate(0, 0.1 + (H - 0.1) / 2, 0);
      return g;
    });
    const panelGeo = trackGeo('panel', () => new THREE.PlaneGeometry(0.72, 0.2));
    const doorGeo = trackGeo('door', () => {
      const g = new THREE.BoxGeometry(0.72, 0.8, 0.03);
      g.translate(0.36, 0, 0); // 铰链在左边缘
      return g;
    });
    const handleGeo = trackGeo('handle', () => new THREE.BoxGeometry(0.03, 0.16, 0.03));
    const leverGeo = trackGeo('lever', () => {
      const g = new THREE.BoxGeometry(0.07, 0.24, 0.05);
      g.translate(0, 0.12, 0); // 绕底部旋转
      return g;
    });
    const knobGeo = trackGeo('knob', () => {
      const g = new THREE.CylinderGeometry(0.055, 0.06, 0.05, 32);
      g.rotateX(Math.PI / 2);
      return g;
    });
    const knobMarkGeo = trackGeo('knobMark', () => new THREE.BoxGeometry(0.012, 0.05, 0.012));
    const lampGeo = trackGeo('lamp', () => {
      const g = new THREE.SphereGeometry(0.035, 24, 16);
      g.translate(0, 0, 0);
      return g;
    });
    const lampBaseGeo = trackGeo('lampBase', () => {
      const g = new THREE.CylinderGeometry(0.045, 0.045, 0.02, 24);
      g.rotateX(Math.PI / 2);
      return g;
    });
    const ledGeo = trackGeo('led', () => new THREE.SphereGeometry(0.016, 16, 12));
    const screenGeo = trackGeo('screen', () => new THREE.PlaneGeometry(0.36, 0.2));
    const bezelGeo = trackGeo('bezel', () => new THREE.BoxGeometry(0.4, 0.24, 0.02));
    const socketGeo = trackGeo('socket', () => new THREE.CylinderGeometry(0.04, 0.04, 0.06, 20));

    // ---- 共享材质（不变） ----
    const plinthMat = trackMat('plinth', () => new THREE.MeshStandardMaterial({ color: 0x1b1e23, roughness: 0.7, metalness: 0.3 }));
    const panelMat = trackMat('panel', () => new THREE.MeshStandardMaterial({ color: 0x2b3038, roughness: 0.5, metalness: 0.6 }));
    const leverMat = trackMat('lever', () => new THREE.MeshStandardMaterial({ color: 0xd94e34, roughness: 0.4, metalness: 0.2 }));
    const knobMat = trackMat('knob', () => new THREE.MeshStandardMaterial({ color: 0x20242a, roughness: 0.35, metalness: 0.7 }));
    const knobMarkMat = trackMat('knobMark', () => new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.6, roughness: 0.5 }));
    const bezelMat = trackMat('bezel', () => new THREE.MeshStandardMaterial({ color: 0x15181c, roughness: 0.4, metalness: 0.7 }));
    const socketMat = trackMat('socket', () => new THREE.MeshStandardMaterial({ color: 0xc9a227, roughness: 0.3, metalness: 0.9 }));
    const handleMat = trackMat('handle', () => new THREE.MeshStandardMaterial({ color: 0x9aa3ad, roughness: 0.3, metalness: 0.9 }));

    // ---- 实例级材质（会变色，必须独立克隆） ----
    bodyMat = new THREE.MeshStandardMaterial({ color: 0x7d8791, roughness: 0.42, metalness: 0.65 });
    const doorMat = new THREE.MeshStandardMaterial({ color: 0x87919b, roughness: 0.42, metalness: 0.65 });
    lampMat = new THREE.MeshStandardMaterial({ color: 0x0a2a12, emissive: 0x22ff66, emissiveIntensity: 1.6, roughness: 0.3 });
    ledMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, emissive: 0x22ff66, emissiveIntensity: 2.0, roughness: 0.3 });
    owned.mats.push(bodyMat, doorMat, lampMat, ledMat);

    // ---- 组装 ----
    const plinth = new THREE.Mesh(plinthGeo, plinthMat);
    plinth.name = 'cab_plinth';
    plinth.position.y = 0.05;
    plinth.castShadow = true;
    plinth.receiveShadow = true;
    plinth.layers.set(Layers.STATIC);
    group.add(plinth);

    const body = new THREE.Mesh(bodyGeo, bodyMat);
    body.name = 'cab_body';
    body.castShadow = true;
    body.receiveShadow = true;
    body.layers.set(Layers.STATIC);
    group.add(body);

    // 顶部面板条（告警灯 + 仪表屏）
    const topPanel = new THREE.Mesh(panelGeo, panelMat);
    topPanel.name = 'cab_panel_top';
    topPanel.position.set(0, 1.86, FRONT + 0.001);
    topPanel.layers.set(Layers.STATIC);
    group.add(topPanel);

    // 告警灯
    const lampBase = new THREE.Mesh(lampBaseGeo, bezelMat);
    lampBase.name = 'cab_lamp_base';
    lampBase.position.set(-0.28, 1.86, FRONT + 0.01);
    lampBase.layers.set(Layers.STATIC);
    group.add(lampBase);

    const lamp = new THREE.Mesh(lampGeo, lampMat);
    lamp.name = 'cab_alarm_lamp';
    lamp.position.set(-0.28, 1.86, FRONT + 0.03);
    lamp.layers.set(Layers.STATIC);
    group.add(lamp);

    // 仪表屏（动态 Canvas 贴图）
    const bezel = new THREE.Mesh(bezelGeo, bezelMat);
    bezel.name = 'cab_meter_bezel';
    bezel.position.set(0.1, 1.86, FRONT + 0.011);
    bezel.layers.set(Layers.STATIC);
    group.add(bezel);

    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 288;
    const c2d = canvas.getContext('2d');
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    const screenMat = new THREE.MeshStandardMaterial({
      color: 0x000000, emissive: 0xffffff, emissiveMap: tex, emissiveIntensity: 1.15, roughness: 0.25
    });
    owned.textures.push(tex);
    owned.mats.push(screenMat);
    const screen = new THREE.Mesh(screenGeo, screenMat);
    screen.name = 'cab_meter_screen';
    screen.position.set(0.1, 1.86, FRONT + 0.022);
    screen.layers.set(Layers.STATIC);
    group.add(screen);
    meter = { canvas, ctx2d: c2d, texture: tex, material: screenMat, dirty: true };

    // 前柜门（铰链在左边缘，向外开启）
    doorPivot = new THREE.Group();
    doorPivot.name = 'cab_door_pivot';
    doorPivot.position.set(-0.36, 1.35, FRONT);
    group.add(doorPivot);

    const door = new THREE.Mesh(doorGeo, doorMat);
    door.name = 'cab_door';
    door.castShadow = true;
    door.layers.set(Layers.INTERACTIVE);
    tagInteractive(door, { deviceId, partId: 'door_front', cursor: 'pointer' });
    doorPivot.add(door);

    const doorHandle = new THREE.Mesh(handleGeo, handleMat);
    doorHandle.name = 'cab_door_handle';
    doorHandle.position.set(0.64, 0, 0.03);
    doorHandle.layers.set(Layers.INTERACTIVE);
    tagInteractive(doorHandle, { deviceId, partId: 'door_front', cursor: 'pointer' });
    doorPivot.add(doorHandle);

    // 主断路器把手
    const breakerPanel = new THREE.Mesh(panelGeo, panelMat);
    breakerPanel.name = 'cab_panel_breaker';
    breakerPanel.position.set(0, 0.72, FRONT + 0.001);
    breakerPanel.layers.set(Layers.STATIC);
    group.add(breakerPanel);

    breakerPivot = new THREE.Group();
    breakerPivot.name = 'cab_breaker_pivot';
    breakerPivot.position.set(0, 0.6, FRONT + 0.03);
    group.add(breakerPivot);

    const lever = new THREE.Mesh(leverGeo, leverMat);
    lever.name = 'cab_breaker_lever';
    lever.castShadow = true;
    lever.layers.set(Layers.INTERACTIVE);
    tagInteractive(lever, { deviceId, partId: 'breaker_main', cursor: 'pointer' });
    breakerPivot.add(lever);

    // 调压旋钮（连续拖拽）
    knobPivot = new THREE.Group();
    knobPivot.name = 'cab_knob_pivot';
    knobPivot.position.set(-0.22, 0.3, FRONT + 0.03);
    group.add(knobPivot);

    const knob = new THREE.Mesh(knobGeo, knobMat);
    knob.name = 'cab_voltage_knob';
    knob.castShadow = true;
    knob.layers.set(Layers.INTERACTIVE);
    tagInteractive(knob, {
      deviceId,
      partId: 'voltage_knob',
      cursor: 'grab',
      drag: { mode: 'rotate', axis: 'z', range: KNOB_RANGE }
    });
    knobPivot.add(knob);

    const knobMark = new THREE.Mesh(knobMarkGeo, knobMarkMat);
    knobMark.name = 'cab_knob_mark';
    knobMark.position.set(0, 0.035, 0.026);
    knobMark.layers.set(Layers.INTERACTIVE);
    tagInteractive(knobMark, {
      deviceId,
      partId: 'voltage_knob',
      cursor: 'grab',
      drag: { mode: 'rotate', axis: 'z', range: KNOB_RANGE }
    });
    knobPivot.add(knobMark);

    // 带电指示 LED
    const led = new THREE.Mesh(ledGeo, ledMat);
    led.name = 'cab_power_led';
    led.position.set(0.22, 0.3, FRONT + 0.015);
    led.layers.set(Layers.STATIC);
    group.add(led);

    // 顶部母线接口
    for (const s of meta.sockets) {
      const sock = new THREE.Mesh(socketGeo, socketMat);
      sock.name = `cab_socket_${s.id}`;
      sock.position.fromArray(s.position);
      sock.position.y -= 0.03;
      sock.castShadow = true;
      sock.layers.set(Layers.STATIC);
      group.add(sock);
    }
  }

  // -------------------------------------------------------------------------
  // 动态仪表绘制（仅在状态变化时重绘，禁止每帧重绘）
  // -------------------------------------------------------------------------
  function drawMeter() {
    if (!meter) return;
    const { ctx2d: c, canvas } = meter;
    const w = canvas.width, h = canvas.height;

    c.fillStyle = '#05080c';
    c.fillRect(0, 0, w, h);

    if (!state.energized) {
      // 失电：黑屏 + 提示
      c.fillStyle = '#3a1010';
      c.fillRect(0, 0, w, h);
      c.fillStyle = '#ff5a4f';
      c.font = 'bold 54px "Segoe UI", "Microsoft YaHei", sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText('失 电', w / 2, h / 2 - 12);
      c.font = '24px "Segoe UI", "Microsoft YaHei", sans-serif';
      c.fillStyle = '#a04a44';
      c.fillText('DE-ENERGIZED', w / 2, h / 2 + 44);
      meter.texture.needsUpdate = true;
      meter.dirty = false;
      return;
    }

    const v = state.voltage;
    const alarmColor = state.alarm === 'fault' ? '#ff4d4d' : state.alarm === 'warn' ? '#ffb020' : '#3fe07a';

    c.fillStyle = '#0a1218';
    c.fillRect(0, 0, w, h);

    // 标题
    c.fillStyle = '#7f8c99';
    c.font = '26px "Segoe UI", "Microsoft YaHei", sans-serif';
    c.textAlign = 'left';
    c.textBaseline = 'top';
    c.fillText('母线电压 BUS VOLTAGE', 24, 20);

    // 主读数
    c.fillStyle = alarmColor;
    c.font = 'bold 108px "Segoe UI", "Microsoft YaHei", sans-serif';
    c.textAlign = 'right';
    c.textBaseline = 'alphabetic';
    c.fillText(v.toFixed(2), w - 96, 172);
    c.font = '40px "Segoe UI", "Microsoft YaHei", sans-serif';
    c.fillStyle = '#9aa7b4';
    c.textAlign = 'left';
    c.fillText('kV', w - 86, 172);

    // 进度条
    const bx = 24, by = 208, bw = w - 48, bh = 26;
    c.fillStyle = '#16212b';
    c.fillRect(bx, by, bw, bh);
    const ratio = Math.min(Math.max(v / VOLTAGE_RANGE[1], 0), 1);
    c.fillStyle = alarmColor;
    c.fillRect(bx, by, bw * ratio, bh);
    c.strokeStyle = '#2a3a48';
    c.lineWidth = 2;
    c.strokeRect(bx, by, bw, bh);

    // 状态行
    c.font = '22px "Segoe UI", "Microsoft YaHei", sans-serif';
    c.fillStyle = '#7f8c99';
    c.textAlign = 'left';
    c.fillText(`断路器: ${state.breakerClosed ? '合闸' : '分闸'}`, 24, 252);
    c.textAlign = 'right';
    c.fillStyle = alarmColor;
    c.fillText(`告警: ${{ normal: '正常', warn: '注意', fault: '故障' }[state.alarm] || state.alarm}`, w - 24, 252);

    meter.texture.needsUpdate = true;
    meter.dirty = false;
  }

  // -------------------------------------------------------------------------
  // 2D 托管标签
  // -------------------------------------------------------------------------
  function buildLabel() {
    statusLabel = ctx.ui.createAnchorLabel(group, {
      position: [0, H + 0.18, 0],
      className: 'twin-label--device',
      html: ''
    });
    owned.labels.push(statusLabel);
    refreshLabel();
  }

  function refreshLabel() {
    if (!statusLabel) return;
    const dot = !state.energized ? 'fault' : state.alarm === 'normal' ? '' : state.alarm;
    const txt = !state.energized
      ? '失电'
      : `${state.voltage.toFixed(1)} kV · ${state.breakerClosed ? '合闸' : '分闸'}`;
    statusLabel.setHTML(
      `<div class="twin-label__row"><span class="twin-label__dot ${dot ? `twin-label__dot--${dot}` : ''}"></span>` +
      `<b>${deviceId}</b><span>${txt}</span></div>`
    );
  }

  // -------------------------------------------------------------------------
  // 状态应用
  // -------------------------------------------------------------------------
  function applyState(instant) {
    anim.doorTarget = state.doorOpen ? 1 : 0;
    anim.breakerTarget = state.breakerClosed ? 0 : 1;
    // 电压 → 旋钮角度（0..270°）
    const norm = Math.min(Math.max(state.voltage / VOLTAGE_RANGE[1], 0), 1);
    anim.knobTarget = norm;

    // 发光表现（告警灯 / 带电 LED / 柜体明暗）与姿态无关，指令到达即生效；
    // 后续闪烁由 update(dt) 继续驱动。
    applyEmissive();

    if (instant) {
      anim.door = anim.doorTarget;
      anim.breaker = anim.breakerTarget;
      anim.knob = anim.knobTarget;
      applyPose();
      meter.dirty = true;
      drawMeter();
      refreshLabel();
    }
  }

  function applyPose() {
    if (doorPivot) doorPivot.rotation.y = anim.door * DOOR_OPEN_ANGLE;
    if (breakerPivot) breakerPivot.rotation.x = anim.breaker * BREAKER_OPEN_ANGLE;
    if (knobPivot) knobPivot.rotation.z = -THREE.MathUtils.degToRad(KNOB_RANGE[0] + anim.knob * (KNOB_RANGE[1] - KNOB_RANGE[0]));
  }

  function applyEmissive() {
    const cfg = ALARM_COLORS[state.alarm] || ALARM_COLORS.normal;
    if (lampMat) {
      _tmpColor.setHex(cfg.color);
      lampMat.emissive.copy(_tmpColor);
      let intensity = cfg.intensity;
      if (!state.energized) intensity = 0.05;
      else if (state.alarm === 'fault') intensity = cfg.intensity * (0.25 + 0.75 * (Math.sin(anim.blink * 9) > 0 ? 1 : 0));
      else if (state.alarm === 'warn') intensity = cfg.intensity * (0.65 + 0.35 * Math.sin(anim.blink * 4));
      lampMat.emissiveIntensity = intensity;
    }
    if (ledMat) {
      _tmpColor2.setHex(state.energized ? 0x22ff66 : 0x331111);
      ledMat.emissive.copy(_tmpColor2);
      ledMat.emissiveIntensity = state.energized ? 2.0 : 0.2;
    }
    if (bodyMat) {
      // 失电时柜体整体压暗（仅改自身材质，不影响其他实例）
      const k = state.energized ? 1 : 0.55;
      _tmpColor.setHex(0x7d8791).multiplyScalar(k);
      bodyMat.color.copy(_tmpColor);
    }
  }

  // -------------------------------------------------------------------------
  // 回执
  // -------------------------------------------------------------------------
  function ack(cmdId, seq, instant) {
    if (!ctx) return;
    const payload = {
      deviceId,
      states: { ...state },
      instant: !!instant
    };
    if (cmdId) payload.cmdId = cmdId;
    ctx.bus.publish({
      type: MsgType.DEVICE_STATE_CHANGED,
      source: `device:${deviceId}`,
      target: 'logic',
      cmdId: cmdId || null,
      seq: seq ?? null,
      payload
    });
  }

  // -------------------------------------------------------------------------
  // 插件接口
  // -------------------------------------------------------------------------
  return {
    /** 设备自行负责摆放到锚点（装配器不再兜底覆盖） */
    ownsTransform: true,

    async mount(_ctx, config) {
      ctx = _ctx;
      group = ctx.group;
      deviceId = config.id || 'sandbox_device';

      build();
      buildLabel();

      // 摆放到场景锚点（原点锁定：底面几何中心）
      const slot = config.slot;
      if (slot) {
        group.position.fromArray(slot.position);
        if (slot.quaternion) group.quaternion.fromArray(slot.quaternion);
      }
      group.userData.deviceOrigin = DEVICE_ORIGIN.FLOOR;

      // 初始状态（config.params 覆盖默认值）
      const p = config.params || {};
      if (typeof p.breakerClosed === 'boolean') state.breakerClosed = p.breakerClosed;
      if (typeof p.doorOpen === 'boolean') state.doorOpen = p.doorOpen;
      if (typeof p.voltage === 'number') state.voltage = p.voltage;
      if (typeof p.energized === 'boolean') state.energized = p.energized;
      if (p.alarm) state.alarm = p.alarm;

      applyState(true);
      ctx.log('info', `设备就绪 ${deviceId} @ ${slot ? slot.slotId : '原点'}，breaker=${state.breakerClosed}`);
    },

    update(dt) {
      anim.blink += dt;
      let moving = false;

      // 柜门
      if (Math.abs(anim.door - anim.doorTarget) > 0.0005) {
        const step = dt / 0.7;
        anim.door = anim.door < anim.doorTarget
          ? Math.min(anim.door + step, anim.doorTarget)
          : Math.max(anim.door - step, anim.doorTarget);
        moving = true;
      }
      // 断路器把手
      if (Math.abs(anim.breaker - anim.breakerTarget) > 0.0005) {
        const step = dt / 0.35;
        anim.breaker = anim.breaker < anim.breakerTarget
          ? Math.min(anim.breaker + step, anim.breakerTarget)
          : Math.max(anim.breaker - step, anim.breakerTarget);
        moving = true;
      }
      // 旋钮（跟随更跟手）
      if (Math.abs(anim.knob - anim.knobTarget) > 0.0005) {
        const step = dt / 0.18;
        anim.knob = anim.knob < anim.knobTarget
          ? Math.min(anim.knob + step, anim.knobTarget)
          : Math.max(anim.knob - step, anim.knobTarget);
        moving = true;
      }

      if (moving) applyPose();

      // 告警闪烁：带电且处于 warn/fault 时逐帧驱动；失电态只需保持常暗
      if (state.alarm !== 'normal') {
        applyEmissive();
      }

      // 仪表按需重绘
      if (meter?.dirty) drawMeter();

      // 动画收敛后统一回执
      if (pendingCmds.length && !moving) {
        settleTimer += dt;
        if (settleTimer >= 0.02) {
          const batch = pendingCmds;
          pendingCmds = [];
          settleTimer = 0;
          for (const c of batch) ack(c.cmdId, c.seq, false);
        }
      }
    },

    onCommand(cmd) {
      const p = cmd.payload || {};
      const instant = !!p.instant;

      // seq 二次校验（内核已过滤，这里是纵深防御）。
      // 快照（instant + 来自 logic）是「权威终态」，必须无条件接受；
      // 且快照不参与 lastSeq 推进——否则它会把 lastSeq 推到较高值，
      // 导致后续正常指令（seq 可能更小）被误判为过期包而丢弃。
      const isSnapshot = instant === true && cmd.source === 'logic';
      if (!isSnapshot && cmd.seq !== undefined && cmd.seq !== null) {
        if (cmd.seq <= lastSeq) {
          ctx?.log('warn', `丢弃过期指令 seq=${cmd.seq} <= ${lastSeq}`);
          return;
        }
        lastSeq = cmd.seq;
      }

      let handled = false;

      if (cmd.type === MsgType.DEVICE_SET_STATE) {
        const st = p.states || {};
        for (const k of Object.keys(st)) {
          if (k in state) { state[k] = st[k]; handled = true; }
        }
        if (handled) meter.dirty = true;
      } else if (cmd.type === MsgType.DEVICE_EXEC) {
        const params = p.params || {};
        switch (p.action) {
          case 'setBreaker':
            state.breakerClosed = !!params.closed;
            handled = true;
            break;
          case 'setDoor':
            state.doorOpen = !!params.open;
            handled = true;
            break;
          case 'setAlarm':
            state.alarm = params.level || 'normal';
            handled = true;
            break;
          case 'setVoltage':
            state.voltage = Math.min(Math.max(Number(params.value) || 0, VOLTAGE_RANGE[0]), VOLTAGE_RANGE[1]);
            handled = true;
            break;
          case 'setEnergized':
            state.energized = !!params.energized;
            handled = true;
            break;
          default:
            ctx?.log('warn', `未知动作 ${p.action}`);
        }
        if (handled) meter.dirty = true;
      }

      if (!handled) return;

      applyState(instant);
      refreshLabel();

      if (instant) {
        ack(cmd.cmdId, cmd.seq, true);
      } else {
        pendingCmds.push({ cmdId: cmd.cmdId || null, seq: cmd.seq ?? null });
        settleTimer = 0;
      }
    },

    unmount() {
      // 释放实例级材质 / 贴图 / 标签
      for (const m of owned.mats) m.dispose();
      for (const t of owned.textures) t.dispose();
      for (const l of owned.labels) l.dispose();
      for (const t of owned.timers) clearTimeout(t);
      owned.mats.length = 0;
      owned.textures.length = 0;
      owned.labels.length = 0;
      owned.timers.length = 0;

      // 归还共享资源（末实例卸载时真正 dispose）
      for (const k of shared.geos) relGeo(k);
      for (const k of shared.mats) relMat(k);
      shared.geos.length = 0;
      shared.mats.length = 0;

      if (group) {
        group.removeFromParent();
        group.clear();
      }

      lampMat = null; ledMat = null; bodyMat = null; meter = null;
      doorPivot = null; breakerPivot = null; knobPivot = null; statusLabel = null;
      pendingCmds = [];
      ctx = null;
      group = null;
    }
  };
}
