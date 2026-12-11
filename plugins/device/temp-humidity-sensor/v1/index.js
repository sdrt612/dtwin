/**
 * 设备插件：温湿度传感器（壁挂/立杆式变送器）
 *
 * 形态：立杆式环境温湿度变送器
 *   · 底盘 + 不锈钢立杆
 *   · 中段变送器机壳（段码式 LCD 显示温度 / 湿度 / 露点）
 *   · 顶部六层防辐射罩（百叶箱）与探头
 *   · 状态 LED（正常 / 预警 / 故障闪烁）
 *
 * 严格边界（docs/08-redlines.md）：
 *   ✓ 只负责自身几何、材质、动画，以及对外声明的 parts / actions / states
 *   ✗ 不自行声明动态光源（发光全部用 emissive，交给宿主 Bloom）
 *   ✗ 不写 Raycaster（可交互部件用 tagInteractive 打标，交互插件负责拾取）
 *   ✗ 不做业务裁决（收到指令只做表现，阈值判定与联动由逻辑服务负责）
 *   ✗ 不直接操作宿主 DOM（2D 标签走 ctx.ui.createAnchorLabel；离屏 canvas 仅用于 LCD 贴图）
 *
 * ── 即插即用接入（manifest）────────────────────────────────────────
 * {
 *   "id": "th_01",
 *   "slotId": "slot_th_01",
 *   "url": "http://127.0.0.1:38902/temp-humidity-sensor/v1/index.js",
 *   "params": { "temperature": 24.6, "humidity": 56, "unit": "C" }
 * }
 *
 * ── 逻辑服务驱动示例 ──────────────────────────────────────────────
 * // 推送实时读数（temperature 恒为 ℃，unit 只影响显示）
 * { type:'device.exec', source:'logic', target:'device:th_01', seq: n, cmdId: 'c1',
 *   payload:{ deviceId:'th_01', action:'setReading', params:{ temperature: 26.8, humidity: 61.5 } } }
 *
 * // 超限告警（阈值规则属于逻辑服务，设备只做表现）
 * { type:'device.exec', payload:{ deviceId:'th_01', action:'setAlarm', params:{ level:'warn' } } }
 *
 * // 重连快照（instant 无条件接受、不推进 seq）
 * { type:'device.setState', source:'logic', payload:{ deviceId:'th_01', instant:true,
 *   states:{ temperature: 26.8, humidity: 61.5, alarm:'warn', enabled:true, unit:'C' } } }
 *
 * // 面板单位切换按键的点按链路（交互插件 → 逻辑 → 设备）
 * //   interact.click { deviceId:'th_01', partId:'btn_unit' }
 * //   → device.exec  { action:'toggleUnit' }
 */

import * as THREE from 'three';
import { MsgType, Layers, tagInteractive } from '@twin/sdk';

export const meta = {
  type: 'device',
  name: 'temp-humidity-sensor',
  version: '1.0.0',
  label: '温湿度传感器',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  // 设备局部坐标视角（camera.focus 的白名单机位）
  viewpoints: {
    front: { position: [0, 1.0, 1.15], target: [0, 0.82, 0.05] },
    panel: { position: [0.03, 0.82, 0.32], target: [0, 0.78, 0.09] },
    shield: { position: [0.55, 1.45, 0.6], target: [0, 1.16, 0] }
  },
  // 对外接线口：变送器底部的 RS485 / 供电出线
  sockets: [
    { id: 'rs485_out', label: 'RS485 / 供电出线', position: [0.055, 0.6, 0.05] }
  ],
  capabilities: {
    // 可交互部件：面板单位切换键
    parts: [
      { id: 'btn_unit', label: '单位切换键', events: ['click'] }
    ],
    // 可调用动作（Flow 节点输入口）
    actions: [
      {
        id: 'setReading',
        label: '推送温湿度读数',
        params: {
          temperature: { type: 'number', default: 24.6, unit: '℃' },
          humidity: { type: 'number', default: 56, unit: '%RH' }
        }
      },
      {
        id: 'setAlarm',
        label: '告警等级',
        params: { level: { type: 'enum', values: ['normal', 'warn', 'fault'] } }
      },
      {
        id: 'setEnabled',
        label: '供电 / 在线',
        params: { on: { type: 'boolean', default: true } }
      },
      {
        id: 'toggleUnit',
        label: '显示单位切换 ℃ / ℉',
        params: {}
      },
      {
        id: 'setPreset',
        label: '演示预设（一键切工况）',
        params: {
          preset: { type: 'enum', values: ['normal', 'hot', 'dry', 'humid', 'fault', 'offline'] }
        }
      }
    ],
    // 对外同步状态（device.stateChanged 回执里会带上全部字段）
    states: {
      temperature: { type: 'number', label: '温度（℃）' },
      humidity: { type: 'number', label: '相对湿度（%RH）' },
      dewPoint: { type: 'number', label: '露点（℃）' },
      unit: { type: 'string', label: '显示单位 C/F' },
      alarm: { type: 'string', label: '告警等级' },
      enabled: { type: 'boolean', label: '供电在线' }
    }
  }
};

// ── 尺寸（米，1 单位 = 1 米）────────────────────────────────────────
const DIM = {
  baseR: 0.16,
  baseH: 0.024,
  poleR: 0.02,
  poleH: 1.1,
  txW: 0.18,
  txH: 0.21,
  txD: 0.075,
  txY: 0.76,
  shieldR: 0.098,
  shieldDiscs: 6
};

// 读数合法区间（越界直接夹紧，避免 NaN 污染 payload）
const RANGE = { temperature: [-40, 85], humidity: [0, 100] };

// 状态 LED 颜色
const LED_COLORS = { normal: 0x2bff9e, warn: 0xffb020, fault: 0xff2d2d };

// 演示预设：读数 + 告警 + 供电，一条指令覆盖全部视觉态
const PRESETS = {
  normal: { temperature: 24.6, humidity: 56, alarm: 'normal', enabled: true },
  hot: { temperature: 38.2, humidity: 43, alarm: 'warn', enabled: true },
  dry: { temperature: 31.5, humidity: 18, alarm: 'warn', enabled: true },
  humid: { temperature: 22.4, humidity: 95, alarm: 'warn', enabled: true },
  fault: { temperature: 24.6, humidity: 56, alarm: 'fault', enabled: true },
  offline: { temperature: 24.6, humidity: 56, alarm: 'normal', enabled: false }
};

export function createPlugin() {
  let ctx = null;
  let group = null;
  let deviceId = 'unknown';
  let built = false;

  // 实例级资源：unmount 必须逐个释放
  const owned = { geos: [], mats: [], textures: [], labels: [], timers: [] };

  // 权威表现态（由逻辑服务下发；temperature 恒为 ℃ 存储）
  const state = {
    temperature: 24.6,
    humidity: 56,
    dewPoint: 15.2,
    unit: 'C',
    alarm: 'normal',
    enabled: true
  };

  // 读数过渡动画：固定时长补间（0.55s 走完），保证确定性收敛与及时回执
  const anim = {
    temp: state.temperature,
    hum: state.humidity,
    fromTemp: state.temperature,
    fromHum: state.humidity,
    toTemp: state.temperature,
    toHum: state.humidity,
    t: 1,
    dur: 0.55
  };

  // 场景对象引用
  let mesh = null; // { ledMat, lcdMat, lcdTex, lcdCtx, ... }

  let label = null;
  let pendingCmds = [];
  let lastSeq = -1;
  let settleTimer = 0;
  let ledBlink = 0;
  let lastDisplayKey = '';
  let redrawClock = 0; // 过渡期限制重绘频率，避免每帧上传贴图

  const own = (x) => { owned.geos.push(x); return x; };
  const ownMat = (x) => { owned.mats.push(x); return x; };
  const ownTex = (x) => { owned.textures.push(x); return x; };

  // =================================================================
  // 建模
  // =================================================================
  function build() {
    const { baseR, baseH, poleR, poleH, txW, txH, txD, txY, shieldR, shieldDiscs } = DIM;
    const poleTop = baseH + poleH;

    // 底盘
    const baseGeo = own(new THREE.CylinderGeometry(baseR, baseR * 1.06, baseH, 40));
    baseGeo.translate(0, baseH / 2, 0);
    const baseMat = ownMat(new THREE.MeshStandardMaterial({ color: 0x333a44, roughness: 0.45, metalness: 0.85 }));
    const base = new THREE.Mesh(baseGeo, baseMat);
    base.name = 'th_base';
    base.castShadow = true;
    base.receiveShadow = true;
    base.layers.set(Layers.STATIC);
    group.add(base);

    // 底盘压环（细节：一圈细亮边）
    const ringGeo = own(new THREE.TorusGeometry(baseR * 0.99, 0.004, 8, 48));
    ringGeo.rotateX(-Math.PI / 2);
    ringGeo.translate(0, baseH * 0.92, 0);
    const ringMat = ownMat(new THREE.MeshStandardMaterial({ color: 0xb9c2cc, roughness: 0.3, metalness: 0.95 }));
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.name = 'th_base_ring';
    ring.layers.set(Layers.STATIC);
    group.add(ring);

    // 立杆
    const poleGeo = own(new THREE.CylinderGeometry(poleR, poleR, poleH, 20));
    poleGeo.translate(0, baseH + poleH / 2, 0);
    const poleMat = ownMat(new THREE.MeshStandardMaterial({ color: 0xc3cad2, roughness: 0.28, metalness: 0.95 }));
    const pole = new THREE.Mesh(poleGeo, poleMat);
    pole.name = 'th_pole';
    pole.castShadow = true;
    pole.layers.set(Layers.STATIC);
    group.add(pole);

    // 变送器机壳（白色工程塑料）
    const txGeo = own(new THREE.BoxGeometry(txW, txH, txD));
    const txMat = ownMat(new THREE.MeshStandardMaterial({ color: 0xdde3e9, roughness: 0.52, metalness: 0.06 }));
    const tx = new THREE.Mesh(txGeo, txMat);
    tx.name = 'th_tx_body';
    tx.position.set(0, txY, poleR + txD / 2 - 0.004);
    tx.castShadow = true;
    tx.receiveShadow = true;
    tx.layers.set(Layers.STATIC);
    group.add(tx);

    // 机壳与立杆的卡箍
    const clampGeo = own(new THREE.BoxGeometry(0.05, 0.055, 0.03));
    const clampMat = ownMat(new THREE.MeshStandardMaterial({ color: 0x9aa4ae, roughness: 0.35, metalness: 0.9 }));
    for (const cy of [txY + txH * 0.34, txY - txH * 0.34]) {
      const clamp = new THREE.Mesh(clampGeo, clampMat);
      clamp.name = 'th_clamp';
      clamp.position.set(0, cy, poleR * 0.55);
      clamp.castShadow = true;
      clamp.layers.set(Layers.STATIC);
      group.add(clamp);
    }

    // 面板边框（深色亚光）
    const bezelGeo = own(new THREE.BoxGeometry(txW * 0.86, txH * 0.64, 0.008));
    const bezelMat = ownMat(new THREE.MeshStandardMaterial({ color: 0x161c24, roughness: 0.42, metalness: 0.35 }));
    const bezel = new THREE.Mesh(bezelGeo, bezelMat);
    bezel.name = 'th_bezel';
    bezel.position.set(0, txY + txH * 0.13, poleR + txD - 0.002);
    bezel.layers.set(Layers.STATIC);
    group.add(bezel);

    // LCD 屏（自发光贴图，靠宿主 Bloom 出微光，不占光源配额）
    // 屏幕尺寸严格按贴图比例（384:288）取，避免数字被拉扁
    const lcd = createDisplay();
    const lcdW = txW * 0.66;
    const lcdGeo = own(new THREE.PlaneGeometry(lcdW, lcdW / (lcd.size[0] / lcd.size[1])));
    const lcdMesh = new THREE.Mesh(lcdGeo, lcd.mat);
    lcdMesh.name = 'th_lcd';
    // 与面板边框同心（边框中心 = txY + txH * 0.13）
    lcdMesh.position.set(0, txY + txH * 0.13, poleR + txD + 0.0025);
    lcdMesh.layers.set(Layers.STATIC);
    group.add(lcdMesh);

    // 状态 LED（自发光小球，位于面板边框上沿）
    const ledGeo = own(new THREE.SphereGeometry(0.008, 14, 10));
    const ledMat = ownMat(new THREE.MeshStandardMaterial({
      color: 0x0b0f13, emissive: LED_COLORS.normal, emissiveIntensity: 1.3, roughness: 0.25
    }));
    const led = new THREE.Mesh(ledGeo, ledMat);
    led.name = 'th_led';
    led.position.set(txW * 0.31, txY + txH * 0.394, poleR + txD + 0.0035);
    led.layers.set(Layers.STATIC);
    group.add(led);

    // 单位切换键（可交互）：橡胶按键 + 深色铭牌凹槽
    const btnGeo = own(new THREE.CylinderGeometry(0.011, 0.011, 0.006, 20));
    btnGeo.rotateX(Math.PI / 2);
    const btnMat = ownMat(new THREE.MeshStandardMaterial({ color: 0xd29922, roughness: 0.42, metalness: 0.35 }));
    const btn = new THREE.Mesh(btnGeo, btnMat);
    btn.name = 'th_btn_unit';
    btn.position.set(-txW * 0.23, txY - txH * 0.315, poleR + txD + 0.003);
    btn.layers.set(Layers.INTERACTIVE);
    group.add(btn);
    tagInteractive(btn, { deviceId, partId: 'btn_unit', cursor: 'pointer' });

    // 按键铭牌（凹槽装饰）
    const plateGeo = own(new THREE.BoxGeometry(0.068, 0.02, 0.003));
    const plateMat = ownMat(new THREE.MeshStandardMaterial({ color: 0x1b2128, roughness: 0.55, metalness: 0.3 }));
    const plate = new THREE.Mesh(plateGeo, plateMat);
    plate.name = 'th_btn_plate';
    plate.position.set(-txW * 0.23, txY - txH * 0.315, poleR + txD + 0.0015);
    plate.layers.set(Layers.STATIC);
    group.add(plate);

    // 出线缆（从机壳底部下垂到立杆）
    const cable = buildCable(poleR, txY, txH);
    group.add(cable);

    // 顶部防辐射罩（多层圆盘，共用几何体）
    const discGeo = own(new THREE.CylinderGeometry(shieldR, shieldR * 0.96, 0.01, 32));
    const shieldMat = ownMat(new THREE.MeshStandardMaterial({ color: 0xe9edf1, roughness: 0.62, metalness: 0.08 }));
    const shieldBaseY = poleTop + 0.02;
    for (let i = 0; i < shieldDiscs; i += 1) {
      const disc = new THREE.Mesh(discGeo, shieldMat);
      disc.name = `th_shield_${i}`;
      disc.position.set(0, shieldBaseY + i * 0.032, 0);
      disc.castShadow = i === shieldDiscs - 1;
      disc.receiveShadow = true;
      disc.layers.set(Layers.STATIC);
      group.add(disc);
    }

    // 罩内立轴 + 探头
    const stalkGeo = own(new THREE.CylinderGeometry(0.012, 0.012, 0.24, 12));
    const stalkMat = ownMat(new THREE.MeshStandardMaterial({ color: 0xaab3bd, roughness: 0.4, metalness: 0.6 }));
    const stalk = new THREE.Mesh(stalkGeo, stalkMat);
    stalk.name = 'th_shield_stalk';
    stalk.position.set(0, shieldBaseY + 0.09, 0);
    stalk.layers.set(Layers.STATIC);
    group.add(stalk);

    const probeGeo = own(new THREE.CylinderGeometry(0.02, 0.016, 0.05, 18));
    const probeMat = ownMat(new THREE.MeshStandardMaterial({ color: 0x8f99a4, roughness: 0.3, metalness: 0.85 }));
    const probe = new THREE.Mesh(probeGeo, probeMat);
    probe.name = 'th_probe';
    probe.position.set(0, shieldBaseY - 0.095, 0);
    probe.castShadow = true;
    probe.layers.set(Layers.STATIC);
    group.add(probe);

    // 罩顶封盖
    const capGeo = own(new THREE.CylinderGeometry(shieldR * 0.92, shieldR * 0.98, 0.016, 32));
    const capMat = ownMat(new THREE.MeshStandardMaterial({ color: 0xf2f5f8, roughness: 0.55, metalness: 0.1 }));
    const cap = new THREE.Mesh(capGeo, capMat);
    cap.name = 'th_shield_cap';
    cap.position.set(0, shieldBaseY + shieldDiscs * 0.032, 0);
    cap.castShadow = true;
    cap.layers.set(Layers.STATIC);
    group.add(cap);

    mesh = { ledMat, lcdMat: lcd.mat, lcdTex: lcd.tex, lcdCtx: lcd.ctx, lcdSize: lcd.size };
    built = true;
    return mesh;
  }

  // 出线缆：机壳底部 → 立杆根部
  function buildCable(poleR, txY, txH) {
    const pts = [
      new THREE.Vector3(0.055, txY - txH / 2, poleR + 0.03),
      new THREE.Vector3(0.075, txY - txH / 2 - 0.12, poleR + 0.045),
      new THREE.Vector3(0.03, 0.42, poleR + 0.03),
      new THREE.Vector3(0.03, 0.05, 0.06)
    ];
    const curve = new THREE.CatmullRomCurve3(pts, false, 'catmullrom', 0.1);
    const geo = own(new THREE.TubeGeometry(curve, 24, 0.006, 8, false));
    const mat = ownMat(new THREE.MeshStandardMaterial({ color: 0x11161c, roughness: 0.75, metalness: 0.1 }));
    const tube = new THREE.Mesh(geo, mat);
    tube.name = 'th_cable';
    tube.castShadow = true;
    tube.layers.set(Layers.STATIC);
    return tube;
  }

  // =================================================================
  // LCD 段码屏（离屏 canvas → CanvasTexture，只在数值变化时重绘）
  // =================================================================
  function createDisplay() {
    const W = 384;
    const H = 288;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const g = canvas.getContext('2d');

    const tex = ownTex(new THREE.CanvasTexture(canvas));
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    tex.needsUpdate = true;

    const mat = ownMat(new THREE.MeshStandardMaterial({
      color: 0x061009,
      emissive: 0xffffff,
      emissiveMap: tex,
      emissiveIntensity: 1.05,
      roughness: 0.35,
      metalness: 0
    }));

    return { mat, tex, ctx: g, size: [W, H] };
  }

  // 屏显配色随告警等级切换
  function displayColor() {
    if (!state.enabled) return 'rgba(110, 200, 170, 0.18)';
    if (state.alarm === 'fault') return '#ff8a8a';
    if (state.alarm === 'warn') return '#ffc247';
    return '#6ff0b8';
  }

  function fmtTemp(celsius, unit) {
    if (!Number.isFinite(celsius)) return '--.-';
    const v = unit === 'F' ? celsius * 9 / 5 + 32 : celsius;
    return v.toFixed(1);
  }

  function fmtHum(rh) {
    return Number.isFinite(rh) ? rh.toFixed(1) : '--.-';
  }

  /**
   * 重绘 LCD。只在「显示内容真的变了」时调用，避免每帧上传贴图。
   * @param {boolean} force
   */
  function redrawDisplay(force = false) {
    if (!mesh) return;
    const g = mesh.lcdCtx;
    const [W, H] = mesh.lcdSize;
    if (!g) return;

    const fault = state.alarm === 'fault';
    const key = [
      fmtTemp(anim.temp, state.unit), fmtHum(anim.hum), state.unit,
      state.enabled ? 1 : 0, state.alarm
    ].join('|');
    if (!force && key === lastDisplayKey) return;
    lastDisplayKey = key;

    const col = displayColor();

    // 背景
    g.fillStyle = '#050d09';
    g.fillRect(0, 0, W, H);

    // 屏面内框
    g.strokeStyle = state.enabled ? 'rgba(111, 240, 184, 0.16)' : 'rgba(111, 240, 184, 0.07)';
    g.lineWidth = 4;
    g.strokeRect(10, 10, W - 20, H - 20);

    // 顶部细分割线
    g.strokeStyle = state.enabled ? 'rgba(111, 240, 184, 0.12)' : 'rgba(111, 240, 184, 0.05)';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(24, 172);
    g.lineTo(W - 24, 172);
    g.stroke();

    g.textBaseline = 'alphabetic';

    const unitSym = state.unit === 'F' ? '℉' : '℃';
    const dead = !state.enabled;

    // ── 第一行：温度 ────────────────────────────────────────────────
    g.fillStyle = 'rgba(111, 240, 184, 0.42)';
    g.font = 'bold 20px "Consolas", monospace';
    g.fillText('T', 26, 48);

    g.fillStyle = col;
    if (fault) {
      // 故障：明确报错，而不是给出一串容易被误读为「无读数」的短横线
      g.font = 'bold 96px "Consolas", "Cascadia Mono", monospace';
      g.fillText('ERR', 26, 144);
    } else {
      const tTxt = dead ? '--.-' : fmtTemp(anim.temp, state.unit);
      g.font = 'bold 104px "Consolas", "Cascadia Mono", monospace';
      g.fillText(tTxt, 26, 148);
      const tW = g.measureText(tTxt).width;
      if (!dead) {
        g.font = 'bold 44px "Consolas", monospace';
        g.fillText(unitSym, 26 + tW + 8, 148);
      }
    }

    // ── 第二行：湿度 ────────────────────────────────────────────────
    if (fault) {
      g.font = 'bold 34px "Microsoft YaHei", "PingFang SC", sans-serif';
      g.fillText('探头故障', 26, 200);
      g.font = 'bold 20px "Consolas", monospace';
      g.globalAlpha = 0.7;
      g.fillText('CHECK PROBE', 26, 238);
      g.globalAlpha = 1;
    } else {
      g.fillStyle = 'rgba(111, 240, 184, 0.42)';
      g.font = 'bold 18px "Consolas", monospace';
      g.fillText('RH', 26, 205);

      const hTxt = dead ? '--.-' : fmtHum(anim.hum);
      g.fillStyle = col;
      g.font = 'bold 54px "Consolas", "Cascadia Mono", monospace';
      g.fillText(hTxt, 26, 258);

      if (!dead) {
        const hW = g.measureText(hTxt).width;
        g.font = 'bold 26px "Consolas", monospace';
        g.fillText('%', 26 + hW + 6, 258);
      }
    }

    // ── 右下角：露点 / 状态 ────────────────────────────────────────
    g.textAlign = 'right';
    g.fillStyle = 'rgba(111, 240, 184, 0.34)';
    g.font = 'bold 17px "Consolas", monospace';
    g.fillText(fault ? 'STATUS' : 'DEW', W - 26, 205);
    g.fillStyle = state.enabled ? 'rgba(111, 240, 184, 0.78)' : 'rgba(111, 240, 184, 0.2)';
    g.font = 'bold 30px "Consolas", monospace';
    if (fault) {
      g.fillStyle = 'rgba(255, 138, 138, 0.9)';
      g.fillText('E2', W - 26, 245);
    } else {
      g.fillText(dead ? '--.-' : `${fmtTemp(state.dewPoint, state.unit)}${unitSym}`, W - 26, 245);
    }

    g.fillStyle = displayColor();
    g.globalAlpha = 0.55;
    g.font = 'bold 16px "Consolas", monospace';
    g.fillText(dead ? 'POWER OFF' : fault ? 'PROBE ERROR' : 'RS485 ONLINE', W - 26, 272);
    g.globalAlpha = 1;
    g.textAlign = 'left';

    // 断电：屏整体压暗
    mesh.lcdMat.emissiveIntensity = state.enabled ? 1.05 : 0.06;
    mesh.lcdTex.needsUpdate = true;
  }

  // =================================================================
  // 2D 托管标签
  // =================================================================
  function buildLabel() {
    label = ctx.ui.createAnchorLabel(group, {
      position: [0, DIM.baseH + DIM.poleH + 0.32, 0],
      className: 'twin-label--device',
      html: ''
    });
    owned.labels.push(label);
    refreshLabel();
  }

  function refreshLabel() {
    if (!label) return;
    const dot = !state.enabled ? 'fault' : state.alarm === 'normal' ? '' : state.alarm;
    const alarmText = !state.enabled ? '离线'
      : state.alarm === 'fault' ? '探头故障'
      : state.alarm === 'warn' ? '超限'
      : '正常';
    const read = state.enabled && state.alarm !== 'fault'
      ? `${fmtTemp(anim.temp, state.unit)}${state.unit === 'F' ? '℉' : '℃'} / ${fmtHum(anim.hum)}%RH`
      : '-- / --';
    label.setHTML(
      '<div class="twin-label__row">'
      + `<span class="twin-label__dot${dot ? ` twin-label__dot--${dot}` : ''}"></span>`
      + `<b>${deviceId}</b><span>${read} · ${alarmText}</span></div>`
    );
  }

  // =================================================================
  // 状态 → 表现
  // =================================================================
  function recomputeDewPoint() {
    const t = state.temperature;
    const rh = state.humidity;
    if (!Number.isFinite(t) || !Number.isFinite(rh) || rh <= 0) {
      state.dewPoint = t;
      return;
    }
    const a = 17.27;
    const b = 237.7;
    const gamma = (a * t) / (b + t) + Math.log(rh / 100);
    const dp = (b * gamma) / (a - gamma);
    state.dewPoint = Number(dp.toFixed(1));
  }

  function applyState(instant) {
    if (!built) return;
    // 从当前显示值补间到目标值；掉电时读数冻结在最后一次有效值
    anim.fromTemp = anim.temp;
    anim.fromHum = anim.hum;
    anim.toTemp = state.temperature;
    anim.toHum = state.humidity;
    anim.t = instant ? 1 : 0;

    const ledColor = LED_COLORS[state.alarm] || LED_COLORS.normal;
    mesh.ledMat.emissive.setHex(ledColor);

    if (instant) {
      anim.temp = anim.toTemp;
      anim.hum = anim.toHum;
      redrawDisplay(true);
      refreshLabel();
    }
  }

  function clamp(v, min, max) {
    if (!Number.isFinite(v)) return null;
    return Math.min(Math.max(v, min), max);
  }

  // ── 回执 ────────────────────────────────────────────────────────
  function ack(cmdId, seq, instant) {
    if (!ctx) return;
    ctx.bus.publish({
      type: MsgType.DEVICE_STATE_CHANGED,
      source: `device:${deviceId}`,
      target: 'logic',
      cmdId: cmdId || null,
      seq: seq ?? null,
      payload: { deviceId, states: { ...state }, instant: !!instant }
    });
  }

  // =================================================================
  // 插件生命周期
  // =================================================================
  return {
    async mount(_ctx, config) {
      ctx = _ctx;
      group = ctx.group;
      deviceId = config?.id || meta.name;

      build();
      buildLabel();

      // 初始状态（manifest 的 params 优先）
      const p = config?.params || {};
      const t0 = clamp(Number(p.temperature), ...RANGE.temperature);
      const h0 = clamp(Number(p.humidity), ...RANGE.humidity);
      if (t0 !== null) {
        state.temperature = t0;
        anim.temp = anim.fromTemp = anim.toTemp = t0;
      }
      if (h0 !== null) {
        state.humidity = h0;
        anim.hum = anim.fromHum = anim.toHum = h0;
      }
      if (p.unit === 'F' || p.unit === 'C') state.unit = p.unit;
      if (p.alarm) state.alarm = p.alarm;
      if (typeof p.enabled === 'boolean') state.enabled = p.enabled;

      recomputeDewPoint();
      applyState(true);

      ctx.log('info', `温湿度传感器就绪 ${deviceId}｜${fmtTemp(state.temperature, 'C')}℃ / ${state.humidity}%RH`);
    },

    update(dt) {
      if (!built) return;

      // 读数补间：0.55s 固定时长 + smoothstep，收敛点精确
      if (anim.t < 1) {
        anim.t = Math.min(1, anim.t + dt / anim.dur);
        const e = anim.t * anim.t * (3 - 2 * anim.t);
        anim.temp = anim.fromTemp + (anim.toTemp - anim.fromTemp) * e;
        anim.hum = anim.fromHum + (anim.toHum - anim.fromHum) * e;
      }

      // 屏显（内部按显示字符串做脏检查；过渡期限速 20Hz 重绘）
      redrawClock += dt;
      if (redrawClock >= 0.05) {
        redrawClock = 0;
        redrawDisplay(false);
      }

      // LED 亮度：正常常亮 / 超限呼吸 / 故障闪烁 / 断电熄灭
      ledBlink += dt;
      let li;
      if (!state.enabled) li = 0.02;
      else if (state.alarm === 'fault') li = Math.sin(ledBlink * 9) > 0 ? 2.6 : 0.12;
      else if (state.alarm === 'warn') li = 1.4 + 0.5 * Math.sin(ledBlink * 4);
      else li = 1.3;
      mesh.ledMat.emissiveIntensity = li;

      // 过渡收敛后统一回执
      const settled = anim.t >= 1;
      if (pendingCmds.length && settled) {
        settleTimer += dt;
        if (settleTimer >= 0.02) {
          const batch = pendingCmds;
          pendingCmds = [];
          settleTimer = 0;
          refreshLabel();
          for (const c of batch) ack(c.cmdId, c.seq, false);
        }
      }
    },

    onCommand(cmd) {
      if (!built) return;
      const p = cmd.payload || {};
      const instant = !!p.instant;

      // 快照（instant 且来自 logic）是权威终态：无条件接受，且不推进 lastSeq
      const isSnapshot = instant === true && cmd.source === 'logic';
      if (!isSnapshot && cmd.seq !== undefined && cmd.seq !== null) {
        if (cmd.seq <= lastSeq) {
          ctx?.log('warn', `丢弃过期指令 seq=${cmd.seq} <= ${lastSeq}`);
          return;
        }
        lastSeq = cmd.seq;
      }

      let handled = false;
      const params = p.params || {};

      if (cmd.type === MsgType.DEVICE_EXEC) {
        switch (p.action) {
          case 'setReading': {
            const t = clamp(Number(params.temperature), ...RANGE.temperature);
            const h = clamp(Number(params.humidity), ...RANGE.humidity);
            if (t !== null) { state.temperature = t; handled = true; }
            if (h !== null) { state.humidity = h; handled = true; }
            break;
          }
          case 'setAlarm': {
            if (params.level) { state.alarm = params.level; handled = true; }
            break;
          }
          case 'setEnabled': {
            if (typeof params.on === 'boolean') { state.enabled = params.on; handled = true; }
            break;
          }
          case 'toggleUnit': {
            state.unit = state.unit === 'C' ? 'F' : 'C';
            handled = true;
            break;
          }
          case 'setPreset': {
            const preset = PRESETS[params.preset];
            if (preset) {
              state.temperature = preset.temperature;
              state.humidity = preset.humidity;
              state.alarm = preset.alarm;
              state.enabled = preset.enabled;
              handled = true;
            }
            break;
          }
          default:
            break;
        }
      } else if (cmd.type === MsgType.DEVICE_SET_STATE && p.states) {
        for (const k of Object.keys(p.states)) {
          if (!(k in state) || k === 'dewPoint') continue; // 露点始终由温湿度推导
          const v = p.states[k];
          if (k === 'temperature') {
            const c = clamp(Number(v), ...RANGE.temperature);
            if (c !== null) { state.temperature = c; handled = true; }
          } else if (k === 'humidity') {
            const c = clamp(Number(v), ...RANGE.humidity);
            if (c !== null) { state.humidity = c; handled = true; }
          } else if (k === 'enabled') {
            if (typeof v === 'boolean') { state.enabled = v; handled = true; }
          } else if (k === 'unit') {
            if (v === 'C' || v === 'F') { state.unit = v; handled = true; }
          } else if (k === 'alarm') {
            if (typeof v === 'string') { state.alarm = v; handled = true; }
          }
        }
      }

      if (!handled) {
        ctx?.log('warn', `未识别的指令：${cmd.type} / ${p.action || ''}`);
        return;
      }

      recomputeDewPoint();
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
      for (const t of owned.timers) clearTimeout(t);
      for (const g of owned.geos) g.dispose();
      for (const m of owned.mats) m.dispose();
      for (const t of owned.textures) t.dispose();
      for (const l of owned.labels) l.dispose();
      owned.geos.length = 0;
      owned.mats.length = 0;
      owned.textures.length = 0;
      owned.labels.length = 0;
      owned.timers.length = 0;

      if (group) {
        group.removeFromParent();
        group.clear();
      }

      mesh = null;
      label = null;
      pendingCmds = [];
      lastDisplayKey = '';
      settleTimer = 0;
      ledBlink = 0;
      redrawClock = 0;
      lastSeq = -1;
      built = false;
      ctx = null;
      group = null;
    }
  };
}
