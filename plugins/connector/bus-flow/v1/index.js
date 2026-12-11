/**
 * 连线/特效插件：母线电流流动（跨设备）
 *
 * ── 严格边界 ──────────────────────────────────────────────────────
 *   ✗ 不介入设备内部状态   → 只按 manifest 绑定的 socket 世界坐标生成几何
 *   ✗ 不做业务裁决         → 是否带电、流向何方完全由 connector.exec 决定
 *   ✗ 不私加实时光源       → 流动条纹用自发光 Shader + 底座统一 Bloom
 *   ✗ 不直接碰 DOM         → 标签走 ctx.ui.createAnchorLabel()
 *   ✗ 不写 Raycaster       → 连线不可拾取
 *
 * ── 工作方式 ──────────────────────────────────────────────────────
 *   1. mount 时按 config.from / config.to（deviceId:socketId）向内核查两端世界坐标
 *   2. 生成一条沿「进线口 → 上方母线桥 → 出线口」的折线管道
 *   3. 自定义 ShaderMaterial 用 UV 滚动表现电流流向，emissive 交给 Bloom
 *   4. 响应 connector.exec 切换 energized / flow / alarm
 */

import * as THREE from 'three';
import { MsgType, Layers } from '@twin/sdk';

export const meta = {
  type: 'connector',
  name: 'bus-flow',
  version: '1.0.0',
  label: '母线电流流动',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  capabilities: {
    // 对外暴露的控制动作端口
    actions: [
      {
        id: 'setFlow',
        label: '电流状态',
        params: {
          energized: { type: 'boolean', default: true },
          flow: { type: 'enum', values: ['forward', 'reverse', 'stop'], default: 'forward' },
          alarm: { type: 'enum', values: ['normal', 'warn', 'fault'], default: 'normal' }
        }
      }
    ],
    // 对外同步的状态属性
    states: {
      energized: { type: 'boolean', label: '带电' },
      flow: { type: 'string', label: '流向' },
      alarm: { type: 'string', label: '告警等级' }
    }
  }
};

// 母线桥抬升高度（米）：从设备顶部接口上行，横向跨越，再下行到对端
const BRIDGE_LIFT = 0.35;
const PIPE_RADIUS = 0.035;
const FLOW_SPEED = 1.6; // UV/秒

const ALARM_COLORS = {
  normal: new THREE.Color(0x35c8ff),
  warn: new THREE.Color(0xffb020),
  fault: new THREE.Color(0xff2d2d)
};

export function createPlugin() {
  let ctx = null;
  let group = null;
  let connectorId = 'unknown';

  const owned = { geos: [], mats: [], textures: [], labels: [], uniforms: [] };
  let tube = null;
  let shaderMat = null;
  let label = null;

  // 权威表现态（由 Logic 服务下发）
  const state = {
    energized: true,
    flow: 'forward',
    alarm: 'normal'
  };

  // 动画当前值（平滑过渡）
  const anim = {
    intensity: 1,
    intensityTarget: 1,
    dir: 1,
    dirTarget: 1,
    color: ALARM_COLORS.normal.clone(),
    colorTarget: ALARM_COLORS.normal.clone(),
    phase: 0
  };

  let pendingCmds = [];
  let lastSeq = -1;
  let settleTimer = 0;
  let alarmBlink = 0;

  // ────────────────────────────────────────────────────────────────
  // 路径生成：进线口 → 上行 → 横向跨越 → 下行 → 出线口
  // ────────────────────────────────────────────────────────────────
  function buildPath(a, b) {
    const topY = Math.max(a.y, b.y) + BRIDGE_LIFT;
    const pts = [
      a.clone(),
      new THREE.Vector3(a.x, topY, a.z),
      new THREE.Vector3(b.x, topY, b.z),
      b.clone()
    ];
    // 去重：两端等高且同轴时避免退化
    const uniq = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      if (pts[i].distanceToSquared(uniq[uniq.length - 1]) > 1e-6) uniq.push(pts[i]);
    }
    if (uniq.length < 2) return null;
    const curve = new THREE.CatmullRomCurve3(uniq, false, 'catmullrom', 0.02);
    return curve;
  }

  // ────────────────────────────────────────────────────────────────
  // 流动条纹 Shader（自发光，不占光源配额）
  // ────────────────────────────────────────────────────────────────
  function buildMaterial() {
    const uniforms = {
      uTime: { value: 0 },
      uPhase: { value: 0 },
      uIntensity: { value: 1 },
      uColor: { value: new THREE.Color(0x35c8ff) },
      uStripe: { value: 14 }
    };
    owned.uniforms.push(uniforms);

    const mat = new THREE.ShaderMaterial({
      uniforms,
      transparent: false,
      vertexShader: /* glsl */`
        varying vec2 vUv;
        varying vec3 vNormal;
        varying vec3 vViewPos;
        void main() {
          vUv = uv;
          vNormal = normalize(normalMatrix * normal);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vViewPos = -mv.xyz;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */`
        uniform float uPhase;
        uniform float uIntensity;
        uniform vec3 uColor;
        uniform float uStripe;
        varying vec2 vUv;
        varying vec3 vNormal;
        varying vec3 vViewPos;

        void main() {
          // 沿管道长度方向的流动条纹
          float s = fract(vUv.x * uStripe - uPhase);
          float stripe = smoothstep(0.0, 0.25, s) * smoothstep(0.85, 0.45, s);

          // 基础管壁 + 条纹发光
          vec3 base = uColor * 0.16;
          vec3 glow = uColor * stripe * uIntensity * 2.4;

          // 简单菲涅尔，让管壁有体积感
          vec3 n = normalize(vNormal);
          vec3 v = normalize(vViewPos);
          float fres = pow(1.0 - abs(dot(n, v)), 2.0);
          vec3 col = base + glow + uColor * fres * 0.25 * uIntensity;

          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `
    });
    owned.mats.push(mat);
    return mat;
  }

  // ────────────────────────────────────────────────────────────────
  // 建模
  // ────────────────────────────────────────────────────────────────
  function build(fromPos, toPos) {
    const curve = buildPath(fromPos, toPos);
    if (!curve) {
      ctx.log('warn', '两端 socket 坐标重合，无法生成连线');
      return false;
    }

    const segs = Math.max(24, Math.round(curve.getLength() * 40));
    const geo = new THREE.TubeGeometry(curve, segs, PIPE_RADIUS, 12, false);
    owned.geos.push(geo);

    shaderMat = buildMaterial();

    tube = new THREE.Mesh(geo, shaderMat);
    tube.name = `bus_flow_${connectorId}`;
    tube.castShadow = false;
    tube.receiveShadow = false;
    // 连线不可拾取：放到静态图层，Raycaster 只扫交互图层
    tube.layers.set(Layers.STATIC);
    group.add(tube);

    // 两端接线端子（纯装饰，共享几何）
    const termGeo = new THREE.SphereGeometry(PIPE_RADIUS * 1.6, 16, 12);
    owned.geos.push(termGeo);
    const termMat = new THREE.MeshStandardMaterial({ color: 0xc9a227, roughness: 0.3, metalness: 0.9 });
    owned.mats.push(termMat);
    for (const [name, p] of [['from', fromPos], ['to', toPos]]) {
      const t = new THREE.Mesh(termGeo, termMat);
      t.name = `bus_terminal_${name}`;
      t.position.copy(p);
      t.layers.set(Layers.STATIC);
      group.add(t);
    }

    ctx.log('info', `连线就绪 ${connectorId}，长度 ${curve.getLength().toFixed(2)} m`);
    return true;
  }

  // ────────────────────────────────────────────────────────────────
  // 2D 托管标签
  // ────────────────────────────────────────────────────────────────
  function buildLabel(pos) {
    label = ctx.ui.createAnchorLabel(group, {
      position: [pos.x, pos.y + 0.12, pos.z],
      className: 'twin-label--device',
      html: ''
    });
    owned.labels.push(label);
    refreshLabel();
  }

  function refreshLabel() {
    if (!label) return;
    const dot = !state.energized ? 'fault' : state.alarm === 'normal' ? '' : state.alarm;
    const txt = !state.energized
      ? '失电'
      : state.flow === 'stop' ? '停电' : state.flow === 'reverse' ? '反向潮流' : '送电中';
    label.setHTML(
      '<div class="twin-label__row">' +
      `<span class="twin-label__dot ${dot ? 'twin-label__dot--' + dot : ''}"></span>` +
      `<b>${connectorId}</b><span>${txt}</span></div>`
    );
  }

  // ────────────────────────────────────────────────────────────────
  // 状态 → 表现
  // ────────────────────────────────────────────────────────────────
  function applyState(instant) {
    anim.intensityTarget = state.energized && state.flow !== 'stop' ? 1 : 0.0;
    anim.dirTarget = state.flow === 'reverse' ? -1 : 1;
    anim.colorTarget = (ALARM_COLORS[state.alarm] || ALARM_COLORS.normal).clone();

    if (instant) {
      anim.intensity = anim.intensityTarget;
      anim.dir = anim.dirTarget;
      anim.color.copy(anim.colorTarget);
      syncUniforms();
      refreshLabel();
    }
  }

  function syncUniforms() {
    if (!shaderMat) return;
    const u = shaderMat.uniforms;
    u.uIntensity.value = anim.intensity;
    u.uColor.value.copy(anim.color);
    u.uPhase.value = anim.phase;
  }

  // ────────────────────────────────────────────────────────────────
  // 回执
  // ────────────────────────────────────────────────────────────────
  function ack(cmdId, seq, instant) {
    if (!ctx) return;
    const payload = { connectorId, states: { ...state }, instant: !!instant };
    if (cmdId) payload.cmdId = cmdId;
    ctx.bus.publish({
      type: MsgType.CONNECTOR_STATE_CHANGED,
      source: `connector:${connectorId}`,
      target: 'logic',
      cmdId: cmdId || null,
      seq: seq ?? null,
      payload
    });
  }

  // ────────────────────────────────────────────────────────────────
  // 插件接口
  // ────────────────────────────────────────────────────────────────
  return {
    async mount(_ctx, config) {
      ctx = _ctx;
      group = ctx.group;
      connectorId = config.id || 'unknown';

      // 按 manifest 绑定关系向内核查询两端 socket 世界坐标
      const [fromDev, fromSock] = String(config.from || '').split(':');
      const [toDev, toSock] = String(config.to || '').split(':');
      if (!fromDev || !fromSock || !toDev || !toSock) {
        throw new Error(`connector ${connectorId}: from/to 必须形如 'deviceId:socketId'`);
      }

      const a = ctx.kernel.getSocketWorldPosition(fromDev, fromSock);
      const b = ctx.kernel.getSocketWorldPosition(toDev, toSock);
      if (!a) throw new Error(`connector ${connectorId}: 找不到 ${fromDev}:${fromSock}`);
      if (!b) throw new Error(`connector ${connectorId}: 找不到 ${toDev}:${toSock}`);

      const ok = build(a, b);
      if (!ok) return;

      const mid = a.clone().lerp(b, 0.5);
      mid.y = Math.max(a.y, b.y) + BRIDGE_LIFT;
      buildLabel(mid);

      // 初始状态
      const p = config.params || {};
      if (typeof p.energized === 'boolean') state.energized = p.energized;
      if (p.flow) state.flow = p.flow;
      if (p.alarm) state.alarm = p.alarm;
      applyState(true);
    },

    update(dt) {
      if (!shaderMat) return;

      // 强度平滑过渡
      if (Math.abs(anim.intensity - anim.intensityTarget) > 0.001) {
        const step = dt / 0.4;
        anim.intensity = anim.intensity < anim.intensityTarget
          ? Math.min(anim.intensity + step, anim.intensityTarget)
          : Math.max(anim.intensity - step, anim.intensityTarget);
      }
      // 流向平滑反转
      if (Math.abs(anim.dir - anim.dirTarget) > 0.001) {
        const step = dt / 0.3;
        anim.dir = anim.dir < anim.dirTarget
          ? Math.min(anim.dir + step, anim.dirTarget)
          : Math.max(anim.dir - step, anim.dirTarget);
      }
      // 颜色平滑过渡
      anim.color.lerp(anim.colorTarget, Math.min(dt / 0.3, 1));

      // 相位推进（带电且非停流时才流动）
      if (anim.intensity > 0.01) {
        anim.phase += dt * FLOW_SPEED * anim.dir;
        // 保持在合理区间，避免长时间运行后浮点精度劣化
        if (anim.phase > 1e4) anim.phase -= 1e4;
        if (anim.phase < -1e4) anim.phase += 1e4;
      }

      // 故障告警闪烁
      alarmBlink += dt;
      let boost = 1;
      if (state.alarm === 'fault' && state.energized) {
        boost = Math.sin(alarmBlink * 9) > 0 ? 1.0 : 0.35;
      } else if (state.alarm === 'warn' && state.energized) {
        boost = 0.75 + 0.25 * Math.sin(alarmBlink * 4);
      }

      const u = shaderMat.uniforms;
      u.uIntensity.value = anim.intensity * boost;
      u.uColor.value.copy(anim.color);
      u.uPhase.value = anim.phase;

      // 动画收敛后统一回执
      const settled = Math.abs(anim.intensity - anim.intensityTarget) <= 0.001
        && Math.abs(anim.dir - anim.dirTarget) <= 0.001;
      if (pendingCmds.length && settled) {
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

      // seq 校验；重连快照（权威终态）无条件接受
      const isSnapshot = instant === true && cmd.source === 'logic';
      if (!isSnapshot && cmd.seq !== undefined && cmd.seq !== null) {
        if (cmd.seq <= lastSeq) {
          ctx?.log('warn', `丢弃过期指令 seq=${cmd.seq} <= ${lastSeq}`);
          return;
        }
        lastSeq = cmd.seq;
      } else if (cmd.seq !== undefined && cmd.seq !== null) {
        lastSeq = Math.max(lastSeq, cmd.seq);
      }

      let handled = false;
      if (cmd.type === MsgType.CONNECTOR_EXEC && p.action === 'setFlow') {
        const params = p.params || {};
        if (typeof params.energized === 'boolean') { state.energized = params.energized; handled = true; }
        if (params.flow) { state.flow = params.flow; handled = true; }
        if (params.alarm) { state.alarm = params.alarm; handled = true; }
      } else if (cmd.type === MsgType.DEVICE_SET_STATE && p.states) {
        // 快照展开时可能以通用 setState 形式下发
        for (const k of Object.keys(p.states)) {
          if (k in state) { state[k] = p.states[k]; handled = true; }
        }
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
      for (const g of owned.geos) g.dispose();
      for (const m of owned.mats) m.dispose();
      for (const t of owned.textures) t.dispose();
      for (const l of owned.labels) l.dispose();
      owned.geos.length = 0;
      owned.mats.length = 0;
      owned.textures.length = 0;
      owned.labels.length = 0;
      owned.uniforms.length = 0;

      if (group) {
        group.removeFromParent();
        group.clear();
      }
      tube = null;
      shaderMat = null;
      label = null;
      pendingCmds = [];
      ctx = null;
      group = null;
    }
  };
}
