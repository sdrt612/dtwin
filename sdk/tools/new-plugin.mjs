/**
 * 插件脚手架生成器（SDK 自带，零依赖）
 *
 * 用法：
 *   node tools/new-plugin.mjs <type> <name> [--label="中文名"]
 *
 *   type: scene | device | connector | interaction
 *
 * 示例：
 *   node tools/new-plugin.mjs device transformer --label="10kV 油浸式变压器"
 *   node tools/new-plugin.mjs scene outdoor-yard --label="户外配电场地"
 *   node tools/new-plugin.mjs connector cable-flow --label="电缆电流"
 *   node tools/new-plugin.mjs interaction vr-hand --label="VR 手柄交互"
 *
 * 生成 plugins/<type>/<name>/v1/index.js —— 可直接运行的骨架，
 * 内含：meta 声明、mount/update/onCommand/unmount 完整生命周期、
 * 资源引用计数释放、以及该类型特有的契约实现。
 */

import { mkdir, writeFile, access } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const TYPES = {
  scene: { dir: 'scene', port: 38901, label: '场景' },
  device: { dir: 'device', port: 38902, label: '设备' },
  interaction: { dir: 'interaction', port: 38903, label: '交互' },
  connector: { dir: 'connector', port: 38906, label: '连线' }
};

const args = process.argv.slice(2);
const type = args[0];
const name = args[1];

if (!type || !name || !TYPES[type]) {
  console.error('用法：node tools/new-plugin.mjs <type> <name> [--label="中文名"]');
  console.error(`  type: ${Object.keys(TYPES).join(' | ')}`);
  console.error('示例：node tools/new-plugin.mjs device transformer --label="10kV 油浸式变压器"');
  process.exit(1);
}
if (!/^[a-z][a-z0-9-]*$/.test(name)) {
  console.error('❌ 插件名只能是小写字母、数字与连字符，且以字母开头');
  process.exit(1);
}

const opt = Object.fromEntries(
  args.filter((a) => a.startsWith('--')).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.slice(2), true] : [a.slice(2, i), a.slice(i + 1)];
  })
);

const T = TYPES[type];
const label = opt.label || name;
const outDir = join(ROOT, 'plugins', T.dir, name, 'v1');
const outFile = join(outDir, 'index.js');

try {
  await access(outFile);
  console.error(`❌ 已存在：${outFile}`);
  process.exit(1);
} catch (e) {
  // 不存在，继续
}

await mkdir(outDir, { recursive: true });

const TEMPLATES = {
  scene: sceneTemplate,
  device: deviceTemplate,
  connector: connectorTemplate,
  interaction: interactionTemplate
};

const src = TEMPLATES[type](name, label);
await writeFile(outFile, src, 'utf8');

const rel = outFile.replace(ROOT, '.').replace(/\\/g, '/');
console.log(`✅ 已生成${T.label}插件：${rel}`);
console.log('');
console.log('下一步：');
console.log('  1. 起环境        node start.mjs');
console.log(`  2. 独立调试      http://127.0.0.1:38900/?debug=${type}&url=http://127.0.0.1:${T.port}/${name}/v1/index.js`);
console.log(`  3. 体检          node tools/check.mjs ${type} http://127.0.0.1:${T.port}/${name}/v1/index.js`);
console.log('  4. 改完刷新即可  插件是纯 ESM 零构建，不用重启服务');
console.log('');
console.log('对应文档：');
console.log(`  docs/${docName(type)}.md`);
console.log('');
console.log('红线提醒（详见 docs/08-redlines.md）：');
for (const line of redlines(type)) console.log(`  · ${line}`);
console.log('');

function docName(t) {
  return { scene: '02-scene', device: '03-device', connector: '04-connector', interaction: '05-interaction' }[t];
}

function redlines(t) {
  const common = [
    '不得打包 three —— 由宿主 Import Maps 统一提供',
    '不得直接操作宿主 DOM（用 ctx.ui.createAnchorLabel）',
    'unmount() 必须释放全部几何体 / 材质 / 贴图'
  ];
  if (t === 'scene') return ['不包含可交互设备本体（设备是独立插件）', '动态光源必须走 ctx.lighting.request() 配额', '必须实现 getSlots() 导出锚点表', ...common];
  if (t === 'device') return ['不得自行声明动态光源（用自发光材质 + 宿主 Bloom）', '交互打标用 tagInteractive()，不写 Raycaster', '只通过 meta.capabilities 暴露抽象能力', ...common];
  if (t === 'connector') return ['不读设备内部状态，只按 manifest 绑定的 socket 生成几何', '不做业务裁决（是否带电由逻辑服务决定）', '不可拾取（放静态图层）', ...common];
  return ['只把物理操作翻译成标准 interact.* 事件', '不写任何业务规则，不直接调用设备方法', 'unmount() 必须注销全部 DOM 监听并还原样式', ...common];
}

// ===========================================================================
// 场景模板
// ===========================================================================
function sceneTemplate(name, label) {
  return `/**
 * 场景插件：${label}
 *
 * 严格边界：
 *   ✓ 只负责建筑壳体、地面、基础灯光与锚点槽位导出
 *   ✗ 不包含可交互设备本体（设备是独立插件）
 *   ✗ 不写射线检测（交互插件的职责）
 *   ✗ 不做业务裁决（逻辑服务的职责）
 *   ✗ 动态光源必须走 ctx.lighting.request() 受限配额
 */

import * as THREE from 'three';
import { Layers, MsgType } from '@twin/sdk';

export const meta = {
  type: 'scene',
  name: '${name}',
  version: '1.0.0',
  label: '${label}',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  // 场景自身的观察视角（camera.focus 可引用）
  viewpoints: {
    overview: { position: [0, 6.5, 9.5], target: [0, 1.0, 0] },
    aisle: { position: [0, 1.7, 4.5], target: [0, 1.2, -1] }
  },
  capabilities: {
    // 场景可被逻辑服务调用的动作
    actions: [
      {
        id: 'setLighting',
        label: '照明模式切换',
        params: { mode: { type: 'enum', values: ['normal', 'emergency'] } }
      }
    ],
    // 场景对外同步的状态
    states: {
      lighting: { type: 'string', label: '照明模式' }
    }
  }
};

// ── 尺寸参数（1 单位 = 1 米）──────────────────────────────────────
const ROOM = { w: 9, d: 7, h: 3.6 };

// ── 锚点定义：设备磁吸的基准位 ───────────────────────────────────
// slotId 必须以 slot_ 开头；position 是地面落脚点；rotationY 是朝向（弧度）
// bounds 是占位盒尺寸，装配台用它画磁吸预览
const SLOT_DEFS = [
  { slotId: 'slot_cab_01', position: [-1.4, 0, 0], rotationY: 0, bounds: [0.8, 2.0, 0.8] },
  { slotId: 'slot_cab_02', position: [1.4, 0, 0], rotationY: 0, bounds: [0.8, 2.0, 0.8] }
];

export function createPlugin() {
  let ctxRef = null;
  let root = null;
  let slots = [];
  let lighting = null;
  const disposables = [];

  const state = { lighting: 'normal' };
  let emergencyMix = 0; // 0 = 正常光，1 = 应急光
  let targetMix = 0;

  const own = (x) => { disposables.push(x); return x; };

  // ── 建筑壳体 ────────────────────────────────────────────────────
  function buildShell(group) {
    const { w, d, h } = ROOM;

    // 地面
    const floorGeo = own(new THREE.PlaneGeometry(w, d));
    floorGeo.rotateX(-Math.PI / 2);
    const floorMat = own(new THREE.MeshStandardMaterial({ color: 0x2b3138, roughness: 0.85, metalness: 0.05 }));
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.name = 'room_floor';
    floor.receiveShadow = true;
    floor.layers.set(Layers.STATIC);
    group.add(floor);

    // 墙体（背面渲染，从外面看是透明的，方便观察室内）
    const wallMat = own(new THREE.MeshStandardMaterial({
      color: 0x39414a, roughness: 0.9, metalness: 0.05, side: THREE.BackSide
    }));
    const boxGeo = own(new THREE.BoxGeometry(w, h, d));
    boxGeo.translate(0, h / 2, 0);
    const shell = new THREE.Mesh(boxGeo, wallMat);
    shell.name = 'room_shell';
    shell.receiveShadow = true;
    shell.layers.set(Layers.STATIC);
    group.add(shell);

    // 地面警示线（纯装饰）
    const stripeGeo = own(new THREE.PlaneGeometry(w - 1.2, 0.08));
    stripeGeo.rotateX(-Math.PI / 2);
    const stripeMat = own(new THREE.MeshBasicMaterial({ color: 0xd29922 }));
    const stripe = new THREE.Mesh(stripeGeo, stripeMat);
    stripe.name = 'room_stripe';
    stripe.position.set(0, 0.006, -d / 2 + 0.9);
    stripe.layers.set(Layers.STATIC);
    group.add(stripe);
  }

  // ── 锚点槽位 ────────────────────────────────────────────────────
  function buildSlots(group) {
    slots = SLOT_DEFS.map((def) => {
      const node = new THREE.Object3D();
      node.name = def.slotId;
      node.position.fromArray(def.position);
      node.rotation.y = def.rotationY || 0;
      node.userData = { slot: true, mount: 'floor', bounds: def.bounds };
      group.add(node);
      // 导出标准锚点表：内核与装配台据此做磁吸
      return {
        slotId: def.slotId,
        position: node.position.toArray(),
        quaternion: node.quaternion.toArray(),
        bounds: def.bounds,
        mount: 'floor'
      };
    });
  }

  // ── 基础灯光（必须走受限配额）──────────────────────────────────
  function buildLighting(group) {
    // 主照明
    const main = new THREE.DirectionalLight(0xffffff, 2.4);
    main.name = 'room_main_light';
    main.position.set(3, 6, 4);
    main.castShadow = true;
    main.shadow.mapSize.set(2048, 2048);
    main.shadow.camera.near = 0.5;
    main.shadow.camera.far = 30;
    main.shadow.camera.left = -7;
    main.shadow.camera.right = 7;
    main.shadow.camera.top = 7;
    main.shadow.camera.bottom = -7;
    main.shadow.bias = -0.0005;
    group.add(main);

    // 应急照明（平时强度 0，切到应急模式才亮）
    const emerg = new THREE.PointLight(0xff3030, 0, 18, 1.6);
    emerg.name = 'room_emergency_light';
    emerg.position.set(0, ROOM.h - 0.4, 0);
    group.add(emerg);

    // 灯具自发光（不占光源配额）
    const lampGeo = own(new THREE.BoxGeometry(1.2, 0.06, 0.3));
    const lampMat = own(new THREE.MeshStandardMaterial({
      color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 2.4
    }));
    const lamp = new THREE.Mesh(lampGeo, lampMat);
    lamp.name = 'room_lamp';
    lamp.position.set(0, ROOM.h - 0.1, 0);
    lamp.layers.set(Layers.STATIC);
    group.add(lamp);

    return { main, emerg, lampMat };
  }

  // ── 照明混合（0 正常 → 1 应急）─────────────────────────────────
  function applyLighting(mix) {
    if (!lighting) return;
    lighting.main.intensity = THREE.MathUtils.lerp(2.4, 0.35, mix);
    lighting.emerg.intensity = THREE.MathUtils.lerp(0, 18, mix);
    lighting.lampMat.emissiveIntensity = THREE.MathUtils.lerp(2.4, 0.15, mix);
    if (ctxRef) ctxRef.scene.environmentIntensity = THREE.MathUtils.lerp(0.55, 0.22, mix);
  }

  return {
    async mount(ctx, config) {
      ctxRef = ctx;
      root = ctx.group;

      buildShell(root);
      buildSlots(root);
      lighting = buildLighting(root);

      // 申请动态光源配额——这是唯一合法途径
      for (const l of [lighting.main, lighting.emerg]) {
        const r = ctx.lighting.request(l);
        if (!r.ok) ctx.log('warn', \`光源配额申请失败：\${r.reason}\`);
      }

      const init = config?.params?.lighting || 'normal';
      state.lighting = init;
      targetMix = init === 'emergency' ? 1 : 0;
      emergencyMix = targetMix;
      applyLighting(emergencyMix);

      ctx.log('info', \`场景就绪，\${slots.length} 个锚点，照明=\${state.lighting}\`);
    },

    /** 导出标准锚点表（3D 磁吸基准）——场景插件必须实现 */
    getSlots() {
      return slots.map((s) => ({ ...s }));
    },

    update(dt) {
      if (!lighting) return;
      if (Math.abs(emergencyMix - targetMix) > 0.001) {
        const step = dt / 0.6; // 0.6s 过渡
        emergencyMix = emergencyMix < targetMix
          ? Math.min(emergencyMix + step, targetMix)
          : Math.max(emergencyMix - step, targetMix);
        applyLighting(emergencyMix);
      }
    },

    onCommand(cmd) {
      const p = cmd.payload || {};
      if (cmd.type === MsgType.SCENE_EXEC && p.action === 'setLighting') {
        const mode = p.params?.mode || 'normal';
        state.lighting = mode;
        targetMix = mode === 'emergency' ? 1 : 0;
        // instant：跳过过渡动画直接落位（重连同步用）
        if (p.instant) {
          emergencyMix = targetMix;
          applyLighting(emergencyMix);
        }
        ctxRef?.bus.publish({
          type: 'scene.stateChanged',
          source: \`scene:\${meta.name}\`,
          cmdId: cmd.cmdId || null,
          seq: cmd.seq ?? null,
          payload: { sceneId: meta.name, states: { lighting: state.lighting } }
        });
        ctxRef?.log('info', \`照明切换 → \${mode}\${p.instant ? ' (instant)' : ''}\`);
      }
    },

    unmount() {
      // 归还光源配额并释放阴影贴图
      for (const l of [lighting?.main, lighting?.emerg]) {
        if (!l) continue;
        ctxRef?.lighting.release(l);
        if (l.shadow?.map) l.shadow.map.dispose();
        l.dispose?.();
      }
      for (const d of disposables) {
        if (d && typeof d.dispose === 'function') d.dispose();
      }
      disposables.length = 0;
      if (root) {
        root.traverse((o) => {
          if (o.geometry) o.geometry.dispose();
          if (o.material) {
            const ms = Array.isArray(o.material) ? o.material : [o.material];
            ms.forEach((m) => {
              for (const k of ['map', 'emissiveMap', 'normalMap', 'roughnessMap', 'metalnessMap']) {
                if (m[k]?.dispose) m[k].dispose();
              }
              m.dispose();
            });
          }
        });
        root.clear();
      }
      slots = [];
      lighting = null;
      ctxRef = null;
      root = null;
    }
  };
}
`;
}

// ===========================================================================
// 设备模板
// ===========================================================================
function deviceTemplate(name, label) {
  return `/**
 * 设备插件：${label}
 *
 * 严格边界：
 *   ✓ 只负责自身几何、材质、动画与对外声明的 parts / actions / states
 *   ✗ 不自行声明动态光源（用自发光材质 + 宿主 Bloom）
 *   ✗ 不写射线检测（用 tagInteractive 打标，交互插件负责拾取）
 *   ✗ 不做业务裁决（收到指令只做表现，是否允许由逻辑服务决定）
 *   ✗ 不直接操作宿主 DOM（2D 标签走 ctx.ui.createAnchorLabel）
 */

import * as THREE from 'three';
import { MsgType, Layers, tagInteractive } from '@twin/sdk';

export const meta = {
  type: 'device',
  name: '${name}',
  version: '1.0.0',
  label: '${label}',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  // 设备自身的观察视角（camera.focus 可引用；也是防穿模的合法机位白名单）
  viewpoints: {
    front: { position: [0, 1.4, 2.6], target: [0, 1.0, 0] },
    panel: { position: [0.5, 1.5, 1.1], target: [0, 1.4, 0.3] }
  },
  // 对外暴露的接线口（Connector 插件按这些 socket 生成跨设备连线）
  sockets: [
    { id: 'bus_in', label: '母线进线口', position: [-0.2, 2.0, 0] },
    { id: 'bus_out', label: '母线出线口', position: [0.2, 2.0, 0] }
  ],
  capabilities: {
    // 对外输出的交互触发端口（Flow 节点输出口）
    parts: [
      { id: 'switch_main', label: '主开关把手', events: ['click'] }
    ],
    // 对外暴露的控制动作端口（Flow 节点输入口）
    actions: [
      { id: 'setSwitch', label: '开关控制', params: { on: { type: 'boolean', default: true } } },
      { id: 'setAlarm', label: '告警灯状态', params: { level: { type: 'enum', values: ['normal', 'warn', 'fault'] } } }
    ],
    // 对外同步的状态属性
    states: {
      switchOn: { type: 'boolean', label: '开关状态' },
      alarm: { type: 'string', label: '告警等级' }
    }
  }
};

// 尺寸（米）
const SIZE = { w: 0.8, h: 2.0, d: 0.8 };

// 告警灯颜色
const ALARM_COLORS = {
  normal: 0x22ff66,
  warn: 0xffb020,
  fault: 0xff2d2d
};

export function createPlugin() {
  let ctx = null;
  let group = null;
  let deviceId = 'unknown';

  // 实例级资源：unmount 时必须全部释放
  const owned = { geos: [], mats: [], textures: [], labels: [], timers: [] };

  // 权威表现态（由逻辑服务下发）
  const state = { switchOn: true, alarm: 'normal' };

  // 动画插值
  const anim = { lever: 0, leverTarget: 0 };
  let pendingCmds = [];
  let lastSeq = -1;
  let settleTimer = 0;
  let blink = 0;

  const own = (x) => {
    if (x?.dispose) owned.geos.push(x);
    return x;
  };
  const ownMat = (x) => { owned.mats.push(x); return x; };

  // ── 建模 ────────────────────────────────────────────────────────
  function build() {
    const { w, h, d } = SIZE;

    // 柜体
    const bodyGeo = own(new THREE.BoxGeometry(w, h, d));
    bodyGeo.translate(0, h / 2, 0);
    const bodyMat = ownMat(new THREE.MeshStandardMaterial({ color: 0x8a9099, roughness: 0.55, metalness: 0.6 }));
    const body = new THREE.Mesh(bodyGeo, bodyMat);
    body.name = 'dev_body';
    body.castShadow = true;
    body.receiveShadow = true;
    body.layers.set(Layers.STATIC);
    group.add(body);

    // 面板（可交互：主开关把手所在区域）
    const panelGeo = own(new THREE.BoxGeometry(w * 0.7, 0.5, 0.04));
    const panelMat = ownMat(new THREE.MeshStandardMaterial({ color: 0x2b3138, roughness: 0.4, metalness: 0.5 }));
    const panel = new THREE.Mesh(panelGeo, panelMat);
    panel.name = 'dev_panel';
    panel.position.set(0, h * 0.72, d / 2 + 0.02);
    panel.layers.set(Layers.INTERACTIVE);
    group.add(panel);
    tagInteractive(panel, { deviceId, partId: 'switch_main', cursor: 'pointer' });

    // 开关把手（绕 X 轴旋转）
    const pivot = new THREE.Group();
    pivot.name = 'dev_switch_pivot';
    pivot.position.set(0, h * 0.72, d / 2 + 0.05);
    group.add(pivot);

    const leverGeo = own(new THREE.BoxGeometry(0.06, 0.26, 0.05));
    leverGeo.translate(0, 0.1, 0);
    const leverMat = ownMat(new THREE.MeshStandardMaterial({ color: 0xd29922, roughness: 0.35, metalness: 0.8 }));
    const lever = new THREE.Mesh(leverGeo, leverMat);
    lever.name = 'dev_switch_lever';
    lever.layers.set(Layers.INTERACTIVE);
    pivot.add(lever);
    tagInteractive(lever, { deviceId, partId: 'switch_main', cursor: 'pointer' });

    // 告警灯（自发光，不占光源配额）
    const lampGeo = own(new THREE.SphereGeometry(0.05, 16, 12));
    const lampMat = ownMat(new THREE.MeshStandardMaterial({
      color: 0x111111, emissive: ALARM_COLORS.normal, emissiveIntensity: 1.6, roughness: 0.3
    }));
    const lamp = new THREE.Mesh(lampGeo, lampMat);
    lamp.name = 'dev_alarm_lamp';
    lamp.position.set(w * 0.3, h * 0.9, d / 2 + 0.03);
    lamp.layers.set(Layers.STATIC);
    group.add(lamp);

    return { pivot, lampMat };
  }

  let parts = null;

  // ── 姿态与发光 ──────────────────────────────────────────────────
  function applyPose() {
    if (!parts) return;
    // 合闸 0°，分闸 -55°
    parts.pivot.rotation.x = -anim.lever * (55 * Math.PI / 180);
  }

  function applyEmissive() {
    if (!parts) return;
    parts.lampMat.emissive.setHex(ALARM_COLORS[state.alarm] || ALARM_COLORS.normal);
  }

  // ── 2D 托管标签 ─────────────────────────────────────────────────
  let label = null;
  function buildLabel() {
    label = ctx.ui.createAnchorLabel(group, {
      position: [0, SIZE.h + 0.18, 0],
      className: 'twin-label--device',
      html: ''
    });
    owned.labels.push(label);
    refreshLabel();
  }

  function refreshLabel() {
    if (!label) return;
    const dot = state.alarm === 'normal' ? '' : state.alarm;
    label.setHTML(
      '<div class="twin-label__row">' +
      \`<span class="twin-label__dot\${dot ? ' twin-label__dot--' + dot : ''}"></span>\` +
      \`<b>\${deviceId}</b><span>\${state.switchOn ? '合闸' : '分闸'}</span></div>\`
    );
  }

  // ── 状态 → 表现 ─────────────────────────────────────────────────
  function applyState(instant) {
    anim.leverTarget = state.switchOn ? 0 : 1;
    applyEmissive();
    if (instant) {
      anim.lever = anim.leverTarget;
      applyPose();
      refreshLabel();
    }
  }

  // ── 回执 ────────────────────────────────────────────────────────
  function ack(cmdId, seq, instant) {
    if (!ctx) return;
    const payload = { deviceId, states: { ...state }, instant: !!instant };
    if (cmdId) payload.cmdId = cmdId;
    ctx.bus.publish({
      type: MsgType.DEVICE_STATE_CHANGED,
      source: \`device:\${deviceId}\`,
      target: 'logic',
      cmdId: cmdId || null,
      seq: seq ?? null,
      payload
    });
  }

  // ── 插件接口 ────────────────────────────────────────────────────
  return {
    async mount(_ctx, config) {
      ctx = _ctx;
      group = ctx.group;
      deviceId = config?.id || meta.name;

      parts = build();
      buildLabel();

      // 初始状态（来自 manifest 的 params）
      const p = config?.params || {};
      if (typeof p.switchOn === 'boolean') state.switchOn = p.switchOn;
      if (p.alarm) state.alarm = p.alarm;
      applyState(true);

      ctx.log('info', \`设备就绪 \${deviceId}\`);
    },

    update(dt) {
      if (!parts) return;

      // 把手动画
      if (Math.abs(anim.lever - anim.leverTarget) > 0.0005) {
        const step = dt / 0.35;
        anim.lever = anim.lever < anim.leverTarget
          ? Math.min(anim.lever + step, anim.leverTarget)
          : Math.max(anim.lever - step, anim.leverTarget);
        applyPose();
      }

      // 告警灯闪烁（故障态）
      blink += dt;
      if (state.alarm === 'fault') {
        parts.lampMat.emissiveIntensity = Math.sin(blink * 9) > 0 ? 2.4 : 0.4;
      } else if (state.alarm === 'warn') {
        parts.lampMat.emissiveIntensity = 1.2 + 0.6 * Math.sin(blink * 4);
      } else {
        parts.lampMat.emissiveIntensity = 1.6;
      }

      // 动画收敛后统一回执
      const settled = Math.abs(anim.lever - anim.leverTarget) <= 0.0005;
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

      // seq 校验：丢弃过期乱序包。
      // 快照（instant + 来自 logic）是权威终态，必须无条件接受，
      // 且不推进 lastSeq——否则会把 lastSeq 推到较高值，导致后续正常指令被误判过期。
      const isSnapshot = instant === true && cmd.source === 'logic';
      if (!isSnapshot && cmd.seq !== undefined && cmd.seq !== null) {
        if (cmd.seq <= lastSeq) {
          ctx?.log('warn', \`丢弃过期指令 seq=\${cmd.seq} <= \${lastSeq}\`);
          return;
        }
        lastSeq = cmd.seq;
      }

      let handled = false;
      if (cmd.type === MsgType.DEVICE_EXEC) {
        if (p.action === 'setSwitch' && typeof p.params?.on === 'boolean') {
          state.switchOn = p.params.on; handled = true;
        } else if (p.action === 'setAlarm' && p.params?.level) {
          state.alarm = p.params.level; handled = true;
        }
      } else if (cmd.type === MsgType.DEVICE_SET_STATE && p.states) {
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
      parts = null;
      label = null;
      pendingCmds = [];
      ctx = null;
      group = null;
    }
  };
}
`;
}

// ===========================================================================
// 连线模板
// ===========================================================================
function connectorTemplate(name, label) {
  return `/**
 * 连线/特效插件：${label}
 *
 * 严格边界：
 *   ✗ 不介入设备内部状态 —— 只按 manifest 绑定的 socket 世界坐标生成几何
 *   ✗ 不做业务裁决 —— 是否带电、流向何方完全由 connector.exec 决定
 *   ✗ 不私加实时光源 —— 流动条纹用自发光 Shader，交给宿主统一 Bloom
 *   ✗ 不直接碰 DOM —— 标签走 ctx.ui.createAnchorLabel()
 *   ✗ 不可拾取 —— 几何放静态图层
 */

import * as THREE from 'three';
import { MsgType, Layers } from '@twin/sdk';

export const meta = {
  type: 'connector',
  name: '${name}',
  version: '1.0.0',
  label: '${label}',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  capabilities: {
    actions: [
      {
        id: 'setFlow',
        label: '流动状态',
        params: {
          energized: { type: 'boolean', default: true },
          flow: { type: 'enum', values: ['forward', 'reverse', 'stop'], default: 'forward' },
          alarm: { type: 'enum', values: ['normal', 'warn', 'fault'], default: 'normal' }
        }
      }
    ],
    states: {
      energized: { type: 'boolean', label: '带电' },
      flow: { type: 'string', label: '流向' },
      alarm: { type: 'string', label: '告警等级' }
    }
  }
};

const BRIDGE_LIFT = 0.35;  // 母线桥抬升高度（米）
const PIPE_RADIUS = 0.035;
const FLOW_SPEED = 1.6;   // UV/秒

const ALARM_COLORS = {
  normal: new THREE.Color(0x35c8ff),
  warn: new THREE.Color(0xffb020),
  fault: new THREE.Color(0xff2d2d)
};

export function createPlugin() {
  let ctx = null;
  let group = null;
  let connectorId = 'unknown';
  const owned = { geos: [], mats: [], textures: [], labels: [] };
  let shaderMat = null;
  let label = null;

  // 权威表现态（由逻辑服务下发）
  const state = { energized: true, flow: 'forward', alarm: 'normal' };

  // 动画插值
  const anim = {
    intensity: 1, intensityTarget: 1,
    dir: 1, dirTarget: 1,
    color: ALARM_COLORS.normal.clone(),
    colorTarget: ALARM_COLORS.normal.clone(),
    phase: 0
  };

  let pendingCmds = [];
  let lastSeq = -1;
  let settleTimer = 0;
  let alarmBlink = 0;

  // ── 路径：进线口 → 上行 → 横向跨越 → 下行 → 出线口 ────────────
  function buildPath(a, b) {
    const topY = Math.max(a.y, b.y) + BRIDGE_LIFT;
    const pts = [
      a.clone(),
      new THREE.Vector3(a.x, topY, a.z),
      new THREE.Vector3(b.x, topY, b.z),
      b.clone()
    ];
    const uniq = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      if (pts[i].distanceToSquared(uniq[uniq.length - 1]) > 1e-6) uniq.push(pts[i]);
    }
    if (uniq.length < 2) return null;
    return new THREE.CatmullRomCurve3(uniq, false, 'catmullrom', 0.02);
  }

  // ── 流动条纹 Shader（自发光，不占光源配额）─────────────────────
  function buildMaterial() {
    const uniforms = {
      uPhase: { value: 0 },
      uIntensity: { value: 1 },
      uColor: { value: new THREE.Color(0x35c8ff) },
      uStripe: { value: 14 }
    };
    const mat = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: /* glsl */\`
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
      \`,
      fragmentShader: /* glsl */\`
        uniform float uPhase;
        uniform float uIntensity;
        uniform vec3 uColor;
        uniform float uStripe;
        varying vec2 vUv;
        varying vec3 vNormal;
        varying vec3 vViewPos;
        void main() {
          float s = fract(vUv.x * uStripe - uPhase);
          float stripe = smoothstep(0.0, 0.25, s) * smoothstep(0.85, 0.45, s);
          vec3 base = uColor * 0.16;
          vec3 glow = uColor * stripe * uIntensity * 2.4;
          vec3 n = normalize(vNormal);
          vec3 v = normalize(vViewPos);
          float fres = pow(1.0 - abs(dot(n, v)), 2.0);
          vec3 col = base + glow + uColor * fres * 0.25 * uIntensity;
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      \`
    });
    owned.mats.push(mat);
    return mat;
  }

  // ── 建模 ────────────────────────────────────────────────────────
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
    const tube = new THREE.Mesh(geo, shaderMat);
    tube.name = \`conn_\${connectorId}\`;
    tube.layers.set(Layers.STATIC); // 不可拾取
    group.add(tube);

    // 两端接线端子（共享几何）
    const termGeo = new THREE.SphereGeometry(PIPE_RADIUS * 1.6, 16, 12);
    owned.geos.push(termGeo);
    const termMat = new THREE.MeshStandardMaterial({ color: 0xc9a227, roughness: 0.3, metalness: 0.9 });
    owned.mats.push(termMat);
    for (const [nm, p] of [['from', fromPos], ['to', toPos]]) {
      const t = new THREE.Mesh(termGeo, termMat);
      t.name = \`conn_terminal_\${nm}\`;
      t.position.copy(p);
      t.layers.set(Layers.STATIC);
      group.add(t);
    }

    ctx.log('info', \`连线就绪 \${connectorId}，长度 \${curve.getLength().toFixed(2)} m\`);
    return true;
  }

  // ── 2D 托管标签 ─────────────────────────────────────────────────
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
    const txt = !state.energized ? '失电'
      : state.flow === 'stop' ? '停电'
      : state.flow === 'reverse' ? '反向' : '送电中';
    label.setHTML(
      '<div class="twin-label__row">' +
      \`<span class="twin-label__dot\${dot ? ' twin-label__dot--' + dot : ''}"></span>\` +
      \`<b>\${connectorId}</b><span>\${txt}</span></div>\`
    );
  }

  // ── 状态 → 表现 ─────────────────────────────────────────────────
  function applyState(instant) {
    anim.intensityTarget = state.energized && state.flow !== 'stop' ? 1 : 0;
    anim.dirTarget = state.flow === 'reverse' ? -1 : 1;
    anim.colorTarget = (ALARM_COLORS[state.alarm] || ALARM_COLORS.normal).clone();
    if (instant) {
      anim.intensity = anim.intensityTarget;
      anim.dir = anim.dirTarget;
      anim.color.copy(anim.colorTarget);
      refreshLabel();
    }
  }

  function ack(cmdId, seq, instant) {
    if (!ctx) return;
    ctx.bus.publish({
      type: MsgType.CONNECTOR_STATE_CHANGED,
      source: \`connector:\${connectorId}\`,
      target: 'logic',
      cmdId: cmdId || null,
      seq: seq ?? null,
      payload: { connectorId, states: { ...state }, instant: !!instant }
    });
  }

  return {
    async mount(_ctx, config) {
      ctx = _ctx;
      group = ctx.group;
      connectorId = config.id || meta.name;

      // 按 manifest 绑定关系向内核查询两端 socket 世界坐标
      const [fromDev, fromSock] = String(config.from || '').split(':');
      const [toDev, toSock] = String(config.to || '').split(':');
      if (!fromDev || !fromSock || !toDev || !toSock) {
        throw new Error(\`connector \${connectorId}: from/to 必须形如 'deviceId:socketId'\`);
      }

      const a = ctx.kernel.getSocketWorldPosition(fromDev, fromSock);
      const b = ctx.kernel.getSocketWorldPosition(toDev, toSock);
      if (!a) throw new Error(\`connector \${connectorId}: 找不到 \${fromDev}:\${fromSock}\`);
      if (!b) throw new Error(\`connector \${connectorId}: 找不到 \${toDev}:\${toSock}\`);

      if (!build(a, b)) return;

      const mid = a.clone().lerp(b, 0.5);
      mid.y = Math.max(a.y, b.y) + BRIDGE_LIFT;
      buildLabel(mid);

      const p = config.params || {};
      if (typeof p.energized === 'boolean') state.energized = p.energized;
      if (p.flow) state.flow = p.flow;
      if (p.alarm) state.alarm = p.alarm;
      applyState(true);
    },

    update(dt) {
      if (!shaderMat) return;

      if (Math.abs(anim.intensity - anim.intensityTarget) > 0.001) {
        const step = dt / 0.4;
        anim.intensity = anim.intensity < anim.intensityTarget
          ? Math.min(anim.intensity + step, anim.intensityTarget)
          : Math.max(anim.intensity - step, anim.intensityTarget);
      }
      if (Math.abs(anim.dir - anim.dirTarget) > 0.001) {
        const step = dt / 0.3;
        anim.dir = anim.dir < anim.dirTarget
          ? Math.min(anim.dir + step, anim.dirTarget)
          : Math.max(anim.dir - step, anim.dirTarget);
      }
      anim.color.lerp(anim.colorTarget, Math.min(dt / 0.3, 1));

      if (anim.intensity > 0.01) {
        anim.phase += dt * FLOW_SPEED * anim.dir;
        if (anim.phase > 1e4) anim.phase -= 1e4;
        if (anim.phase < -1e4) anim.phase += 1e4;
      }

      alarmBlink += dt;
      let boost = 1;
      if (state.alarm === 'fault' && state.energized) boost = Math.sin(alarmBlink * 9) > 0 ? 1.0 : 0.35;
      else if (state.alarm === 'warn' && state.energized) boost = 0.75 + 0.25 * Math.sin(alarmBlink * 4);

      const u = shaderMat.uniforms;
      u.uIntensity.value = anim.intensity * boost;
      u.uColor.value.copy(anim.color);
      u.uPhase.value = anim.phase;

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

      // 快照是权威终态：无条件接受，且不推进 lastSeq
      const isSnapshot = instant === true && cmd.source === 'logic';
      if (!isSnapshot && cmd.seq !== undefined && cmd.seq !== null) {
        if (cmd.seq <= lastSeq) {
          ctx?.log('warn', \`丢弃过期指令 seq=\${cmd.seq} <= \${lastSeq}\`);
          return;
        }
        lastSeq = cmd.seq;
      }

      let handled = false;
      if (cmd.type === MsgType.CONNECTOR_EXEC && p.action === 'setFlow') {
        const params = p.params || {};
        if (typeof params.energized === 'boolean') { state.energized = params.energized; handled = true; }
        if (params.flow) { state.flow = params.flow; handled = true; }
        if (params.alarm) { state.alarm = params.alarm; handled = true; }
      } else if (cmd.type === MsgType.DEVICE_SET_STATE && p.states) {
        for (const k of Object.keys(p.states)) {
          if (k in state) { state[k] = p.states[k]; handled = true; }
        }
      }

      if (!handled) return;
      applyState(instant);
      refreshLabel();

      if (instant) ack(cmd.cmdId, cmd.seq, true);
      else { pendingCmds.push({ cmdId: cmd.cmdId || null, seq: cmd.seq ?? null }); settleTimer = 0; }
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

      if (group) { group.removeFromParent(); group.clear(); }
      shaderMat = null;
      label = null;
      pendingCmds = [];
      ctx = null;
      group = null;
    }
  };
}
`;
}

// ===========================================================================
// 交互模板
// ===========================================================================
function interactionTemplate(name, label) {
  return `/**
 * 交互插件：${label}
 *
 * 严格边界：
 *   ✓ 只把物理操作翻译成标准 interact.* 事件上报总线
 *   ✗ 不写任何业务规则（是否允许操作由逻辑服务裁决）
 *   ✗ 不直接调用设备方法（设备只被动响应指令）
 *   ✗ unmount() 必须注销全部 DOM 监听并还原样式，不留残留
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  MsgType, DragPhase, Layers, findInteractiveAncestor, normalizeDrag
} from '@twin/sdk';

export const meta = {
  type: 'interaction',
  name: '${name}',
  version: '1.0.0',
  label: '${label}',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  capabilities: {
    // 交互插件不声明业务能力，只声明自己支持的输入形态
    inputs: ['mouse', 'wheel', 'keyboard'],
    events: [MsgType.INTERACT_CLICK, MsgType.INTERACT_DOUBLE_CLICK, MsgType.INTERACT_HOVER, MsgType.INTERACT_DRAG]
  }
};

// 手感参数
const CLICK_MAX_MOVE = 5;        // px，超过则视为拖拽视角
const CLICK_MAX_TIME = 350;      // ms
const DOUBLE_CLICK_GAP = 300;    // ms
const HOVER_THROTTLE = 50;       // ms
const DRAG_PIXELS_PER_UNIT = 220; // 拖满整个 range 需要的像素数

export function createPlugin() {
  let ctx = null;
  let controls = null;
  let interactiveRoot = null;
  const listeners = [];

  const _ndc = new THREE.Vector2();
  const _ray = new THREE.Raycaster();

  const pointer = { x: 0, y: 0, downX: 0, downY: 0, downTime: 0, isDown: false, moved: false };
  let lastClickTime = 0;
  let lastClickKey = '';
  let lastHoverCheck = 0;
  let drag = null;
  let fly = null;

  function addListener(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    listeners.push(() => target.removeEventListener(type, fn, opts));
  }

  // ── 拾取：只扫交互图层，命中后沿 parent 链找首个 interactive 节点 ──
  function pick(clientX, clientY) {
    const rect = ctx.canvas.getBoundingClientRect();
    _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    _ray.setFromCamera(_ndc, ctx.camera);
    _ray.layers.set(Layers.INTERACTIVE);
    if (!interactiveRoot) return null;
    const hits = _ray.intersectObject(interactiveRoot, true);
    for (const h of hits) {
      // findInteractiveAncestor 返回 { node, deviceId, partId, drag, cursor }
      const info = findInteractiveAncestor(h.object);
      if (info) return { ...info, point: h.point };
    }
    return null;
  }

  function emit(type, hit, extra = {}) {
    ctx.bus.publish({
      type,
      source: \`interaction:\${meta.name}\`,
      target: 'logic',
      payload: { deviceId: hit.deviceId, partId: hit.partId, ...extra }
    });
  }

  // ── 连续拖拽 ────────────────────────────────────────────────────
  function startDrag(hit, clientX, clientY) {
    const d = hit.drag;
    if (!d) return false;
    drag = {
      hit,
      constraint: d,
      startX: clientX,
      startY: clientY,
      startValue: d.range ? d.range[0] : 0,
      value: d.range ? d.range[0] : 0
    };
    controls.enabled = false;
    emit(MsgType.INTERACT_DRAG, hit, {
      phase: DragPhase.START,
      value: normalizeDrag(drag.startValue, d.range),
      constraint: { mode: d.mode, axis: d.axis, range: d.range }
    });
    return true;
  }

  function moveDrag(clientX, clientY) {
    if (!drag) return;
    const d = drag.constraint;
    let delta;
    if (d.axis === 'y') delta = (drag.startY - clientY) / DRAG_PIXELS_PER_UNIT;
    else delta = (clientX - drag.startX) / DRAG_PIXELS_PER_UNIT;
    const span = (d.range?.[1] ?? 1) - (d.range?.[0] ?? 0);
    const value = Math.min(Math.max(drag.startValue + delta * span, d.range?.[0] ?? 0), d.range?.[1] ?? 1);
    drag.value = value;
    emit(MsgType.INTERACT_DRAG, drag.hit, {
      phase: DragPhase.MOVE,
      value: normalizeDrag(value, d.range),
      constraint: { mode: d.mode, axis: d.axis, range: d.range }
    });
  }

  function endDrag() {
    if (!drag) return;
    const d = drag.constraint;
    emit(MsgType.INTERACT_DRAG, drag.hit, {
      phase: DragPhase.END,
      value: normalizeDrag(drag.value, d.range),
      constraint: { mode: d.mode, axis: d.axis, range: d.range }
    });
    drag = null;
    controls.enabled = true;
  }

  // ── 指针事件 ────────────────────────────────────────────────────
  function onPointerDown(e) {
    if (e.button !== 0) return;
    pointer.isDown = true;
    pointer.moved = false;
    pointer.x = pointer.downX = e.clientX;
    pointer.y = pointer.downY = e.clientY;
    pointer.downTime = performance.now();

    const hit = pick(e.clientX, e.clientY);
    if (hit && startDrag(hit, e.clientX, e.clientY)) return;
  }

  function onPointerMove(e) {
    if (drag) { moveDrag(e.clientX, e.clientY); return; }
    if (pointer.isDown) {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      if (Math.hypot(e.clientX - pointer.downX, e.clientY - pointer.downY) > CLICK_MAX_MOVE) {
        pointer.moved = true;
      }
      return;
    }
    // hover（节流）
    const now = performance.now();
    if (now - lastHoverCheck < HOVER_THROTTLE) return;
    lastHoverCheck = now;
    const hit = pick(e.clientX, e.clientY);
    if (hit) {
      ctx.canvas.style.cursor = hit.cursor || 'pointer';
      emit(MsgType.INTERACT_HOVER, hit, { enter: true });
    } else {
      ctx.canvas.style.cursor = '';
    }
  }

  function onPointerUp(e) {
    if (drag) { endDrag(); pointer.isDown = false; return; }
    if (!pointer.isDown) return;
    pointer.isDown = false;

    const elapsed = performance.now() - pointer.downTime;
    if (pointer.moved || elapsed > CLICK_MAX_TIME) return;

    const hit = pick(e.clientX, e.clientY);
    if (!hit) return;

    const key = \`\${hit.deviceId}:\${hit.partId}\`;
    const now = performance.now();
    if (now - lastClickTime < DOUBLE_CLICK_GAP && lastClickKey === key) {
      emit(MsgType.INTERACT_DOUBLE_CLICK, hit);
      lastClickTime = 0;
      lastClickKey = '';
    } else {
      emit(MsgType.INTERACT_CLICK, hit);
      lastClickTime = now;
      lastClickKey = key;
    }
  }

  // ── 相机运镜（响应 camera.focus 指令）──────────────────────────
  function focusCamera(cmd) {
    const p = cmd.payload || {};
    const rec = ctx.kernel?.plugins?.get(\`device:\${p.deviceId}\`);
    const vp = rec?.meta?.viewpoints?.[p.viewpoint];
    if (!vp) return;
    rec.group.updateWorldMatrix(true, false);
    fly = {
      fromPos: ctx.camera.position.clone(),
      toPos: new THREE.Vector3().fromArray(vp.position).applyMatrix4(rec.group.matrixWorld),
      fromTgt: controls.target.clone(),
      toTgt: new THREE.Vector3().fromArray(vp.target || [0, 0, 0]).applyMatrix4(rec.group.matrixWorld),
      t: 0,
      dur: Math.max(0.05, p.duration ?? 0.8)
    };
  }

  function updateFly(dt) {
    if (!fly) return;
    fly.t = Math.min(fly.t + dt / fly.dur, 1);
    const k = fly.t * fly.t * (3 - 2 * fly.t);
    ctx.camera.position.lerpVectors(fly.fromPos, fly.toPos, k);
    controls.target.lerpVectors(fly.fromTgt, fly.toTgt, k);
    controls.update();
    if (fly.t >= 1) fly = null;
  }

  return {
    async mount(_ctx) {
      ctx = _ctx;
      interactiveRoot = ctx.kernel?.root || ctx.scene;

      controls = new OrbitControls(ctx.camera, ctx.canvas);
      controls.enableDamping = true;
      controls.dampingFactor = 0.12;
      controls.maxPolarAngle = Math.PI / 2 - 0.02;
      controls.minDistance = 0.6;
      controls.maxDistance = 60;

      const opts = { passive: true };
      addListener(ctx.canvas, 'pointerdown', onPointerDown, opts);
      addListener(ctx.canvas, 'pointermove', onPointerMove, opts);
      addListener(ctx.canvas, 'pointerup', onPointerUp, opts);
      addListener(ctx.canvas, 'pointercancel', () => { if (drag) endDrag(); pointer.isDown = false; }, opts);

      ctx.log('info', '交互就绪');
    },

    update(dt) {
      updateFly(dt);
    },

    onCommand(cmd) {
      if (cmd.type === MsgType.CAMERA_FOCUS) focusCamera(cmd);
    },

    unmount() {
      for (const off of listeners) off();
      listeners.length = 0;
      if (ctx?.canvas) ctx.canvas.style.cursor = '';
      try { controls?.dispose(); } catch (e) { /* noop */ }
      controls = null;
      drag = null;
      fly = null;
      interactiveRoot = null;
      ctx = null;
    }
  };
}
`;
}
