/**
 * 设备插件脚手架：生成一个契约完整、可直接进 Sandbox 的新设备插件骨架。
 *
 * 用法：
 *   node tools/new-device.mjs <name> [--label="中文名"] [--dir=<输出目录>]
 *   node tools/new-device.mjs transformer --label="10kV 油浸式变压器"
 *
 * 生成的插件：
 *   - meta 契约字段齐全（内核 validateMeta 必填项 + Sandbox 面板所需字段）
 *   - 资源策略正确（共享几何体走引用计数，会变色材质走实例级）
 *   - 交互打标、2D 标签托管、seq/instant/cmdId 回执、彻底卸载全部就位
 *   - 占位 TODO 清晰标注，照着填即可
 */

import { mkdir, writeFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const argv = process.argv.slice(2);
const name = argv.find((a) => !a.startsWith('--'));
if (!name) {
  console.error('用法：node tools/new-device.mjs <name> [--label="中文名"] [--dir=<输出目录>]');
  console.error('示例：node tools/new-device.mjs transformer --label="10kV 油浸式变压器"');
  process.exit(1);
}
if (!/^[a-z][a-z0-9-]*$/.test(name)) {
  console.error(`插件名只能用小写字母、数字和连字符，且以字母开头。收到：${name}`);
  process.exit(1);
}

const opt = Object.fromEntries(
  argv.filter((a) => a.startsWith('--')).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.slice(2), '1'] : [a.slice(2, i), a.slice(i + 1)];
  })
);

const label = opt.label || name;
const outRoot = resolve(opt.dir || join(ROOT, 'plugins/device'));
const outDir = join(outRoot, name, 'v1');

const TEMPLATE = `/**
 * 设备插件：${label}
 *
 * ── 严格边界（不可越线）────────────────────────────────────────────
 *   ✗ 不写 Raycaster            → 拾取由 Interaction 插件统一负责
 *   ✗ 不私加实时动态光源        → 告警灯/屏显一律用 emissive 自发光
 *   ✗ 不直接碰 DOM              → 2D 标签必须走 ctx.ui.createAnchorLabel()
 *   ✗ 不调用其他设备            → 跨设备协同由 Logic 服务裁决
 *   ✗ 不做业务裁决              → 只负责「把权威状态演出来」
 *   ✗ 不私自开 requestAnimationFrame → 动画一律写在 update(dt) 里
 *   ✗ update(dt) 中不 new 对象  → 复用预分配的临时 Vector3/Quaternion
 *
 * ── 空间基准 ─────────────────────────────────────────────────────
 *   右手坐标系，Y 轴朝上，1 单位 = 1 米，正面朝 +Z
 *   原点锁定：落地设备 = 底面几何中心 (0,0,0)
 */

import * as THREE from 'three';
import { MsgType, Layers, tagInteractive, DEVICE_ORIGIN } from '@twin/sdk';

// ════════════════════════════════════════════════════════════════════
// 1. meta 契约（内核加载前强制校验，字段不可缺）
// ════════════════════════════════════════════════════════════════════
export const meta = {
  type: 'device',
  name: '${name}',
  version: '1.0.0',
  label: '${label}',

  // 引擎与协议版本兼容声明（底座加载前强制校验，不兼容会被拦截并降级占位盒）
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },

  // 标准观察视角锚点（相对设备局部坐标系，供 camera.focus 精准对焦防穿模）
  viewpoints: {
    front: { position: [0, 1.2, 2.6], target: [0, 1.0, 0] },
    panel: { position: [0, 1.5, 1.1], target: [0, 1.45, 0.4] }
    // TODO 按需补充更多视角，Sandbox 会自动生成对应按钮
  },

  // 跨设备物理/视觉连接端口（供 Connector 插件挂载电缆或母线流向）
  sockets: [
    // TODO 补充真实端口；无跨设备连接需求可留空数组
    // { id: 'bus_in',  label: '母线进线口', position: [-0.2, 1.9, 0] },
    // { id: 'bus_out', label: '母线出线口', position: [ 0.2, 1.9, 0] }
  ],

  capabilities: {
    // 对外输出的交互触发端口（Flow 节点输出口）
    parts: [
      // TODO 替换为真实可操作部件
      { id: 'main_switch', label: '主开关', events: ['click'] },
      {
        id: 'adjust_knob',
        label: '调节旋钮',
        events: ['drag'],
        // 连续交互约束：交互插件据此把屏幕拖拽投影为 0..1 归一化值
        drag: { mode: 'rotate', axis: 'z', range: [0, 270] }
      }
    ],

    // 对外暴露的控制动作端口（Flow 节点输入口）
    actions: [
      // TODO 替换为真实动作；params 的 type 决定 Sandbox 生成的控件形态
      { id: 'setSwitch', label: '开关控制', params: { on: { type: 'boolean', default: true } } },
      { id: 'setAlarm', label: '告警灯状态', params: { level: { type: 'enum', values: ['normal', 'warn', 'fault'] } } }
    ],

    // 对外同步的状态属性（Flow 条件判断与面板绑定）
    states: {
      // TODO 替换为真实状态；Sandbox 状态监视面板会实时显示
      switchOn: { type: 'boolean', label: '开关状态' },
      alarm: { type: 'string', label: '告警等级' }
    }
  }
};

// ════════════════════════════════════════════════════════════════════
// 2. 模块级共享资源（引用计数，批量实例共享，末实例卸载时释放）
// ════════════════════════════════════════════════════════════════════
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

// TODO 按真实尺寸调整（米）。原点 = 底面几何中心，正面朝 +Z。
const W = 0.8, H = 1.6, D = 0.6;
const FRONT = D / 2;

const ALARM_COLORS = {
  normal: { color: 0x22ff66, intensity: 1.6 },
  warn: { color: 0xffb020, intensity: 2.6 },
  fault: { color: 0xff2d2d, intensity: 3.4 }
};

// ════════════════════════════════════════════════════════════════════
// 3. 插件工厂
// ════════════════════════════════════════════════════════════════════
export function createPlugin() {
  let ctx = null;
  let group = null;
  let deviceId = 'unknown';

  // 实例级资源（卸载时必须全部释放，否则 Quality Gate 显存泄漏项会红）
  const owned = { geos: [], mats: [], textures: [], labels: [], timers: [] };
  const shared = { geos: [], mats: [] };

  // 节点引用
  let switchPivot = null;
  let knobPivot = null;
  let lampMat = null;
  let statusLabel = null;

  // 权威表现态（由 Logic 服务下发，这里只负责演出来，不做业务裁决）
  const state = {
    switchOn: true,
    alarm: 'normal'
  };

  // 动画当前值与目标值
  const anim = {
    sw: 0, swTarget: 0,
    knob: 0, knobTarget: 0,
    blink: 0
  };

  let pendingCmds = []; // 等待动画收敛后回执的 cmdId
  let lastSeq = -1;
  let settleTimer = 0;

  // 预分配临时对象（update 中禁止 new，避免 GC 抖动）
  const _tmpColor = new THREE.Color();

  const trackGeo = (k, f) => { shared.geos.push(k); return geo(k, f); };
  const trackMat = (k, f) => { shared.mats.push(k); return mat(k, f); };

  // ────────────────────────────────────────────────────────────────
  // 建模
  // ────────────────────────────────────────────────────────────────
  function build() {
    // ---- 共享几何体（不变，批量实例共用）----
    const bodyGeo = trackGeo('body', () => {
      const g = new THREE.BoxGeometry(W, H, D);
      g.translate(0, H / 2, 0); // 底面落在 y=0
      return g;
    });
    const leverGeo = trackGeo('lever', () => {
      const g = new THREE.BoxGeometry(0.06, 0.2, 0.04);
      g.translate(0, 0.1, 0); // 绕底部旋转
      return g;
    });
    const knobGeo = trackGeo('knob', () => {
      const g = new THREE.CylinderGeometry(0.05, 0.055, 0.05, 32);
      g.rotateX(Math.PI / 2);
      return g;
    });
    const lampGeo = trackGeo('lamp', () => new THREE.SphereGeometry(0.035, 24, 16));

    // ---- 共享材质（不变）----
    const leverMat = trackMat('lever', () => new THREE.MeshStandardMaterial({ color: 0xd94e34, roughness: 0.4, metalness: 0.2 }));
    const knobMat = trackMat('knob', () => new THREE.MeshStandardMaterial({ color: 0x20242a, roughness: 0.35, metalness: 0.7 }));

    // ---- 实例级材质（会变色，必须独立克隆，防止操作一台导致全员变色）----
    const bodyMat = new THREE.MeshStandardMaterial({ color: 0x7d8791, roughness: 0.42, metalness: 0.65 });
    lampMat = new THREE.MeshStandardMaterial({ color: 0x0a2a12, emissive: 0x22ff66, emissiveIntensity: 1.6, roughness: 0.3 });
    owned.mats.push(bodyMat, lampMat);

    // ---- 柜体（静态，不参与拾取）----
    const body = new THREE.Mesh(bodyGeo, bodyMat);
    body.name = 'body';
    body.castShadow = true;
    body.receiveShadow = true;
    body.layers.set(Layers.STATIC);
    group.add(body);

    // ---- 告警灯（自发光，不占光源配额）----
    const lamp = new THREE.Mesh(lampGeo, lampMat);
    lamp.name = 'alarm_lamp';
    lamp.position.set(-W / 2 + 0.12, H - 0.12, FRONT + 0.02);
    lamp.layers.set(Layers.STATIC);
    group.add(lamp);

    // ---- 主开关（可点击）----
    switchPivot = new THREE.Group();
    switchPivot.name = 'switch_pivot';
    switchPivot.position.set(0, H * 0.55, FRONT + 0.02);
    group.add(switchPivot);

    const lever = new THREE.Mesh(leverGeo, leverMat);
    lever.name = 'main_switch';
    lever.castShadow = true;
    lever.layers.set(Layers.INTERACTIVE);
    tagInteractive(lever, { deviceId, partId: 'main_switch', cursor: 'pointer' });
    switchPivot.add(lever);

    // ---- 调节旋钮（连续拖拽）----
    knobPivot = new THREE.Group();
    knobPivot.name = 'knob_pivot';
    knobPivot.position.set(W / 2 - 0.15, H * 0.3, FRONT + 0.03);
    group.add(knobPivot);

    const knob = new THREE.Mesh(knobGeo, knobMat);
    knob.name = 'adjust_knob';
    knob.castShadow = true;
    knob.layers.set(Layers.INTERACTIVE);
    tagInteractive(knob, {
      deviceId,
      partId: 'adjust_knob',
      cursor: 'grab',
      drag: { mode: 'rotate', axis: 'z', range: [0, 270] }
    });
    knobPivot.add(knob);

    // TODO 继续补充真实部件；需要动态仪表屏时参考 hv-cabinet/v1 的 drawMeter()
  }

  // ────────────────────────────────────────────────────────────────
  // 2D 托管标签（严禁直接操作宿主 DOM）
  // ────────────────────────────────────────────────────────────────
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
    const dot = state.alarm === 'normal' ? '' : state.alarm;
    statusLabel.setHTML(
      '<div class="twin-label__row">' +
      \`<span class="twin-label__dot \${dot ? 'twin-label__dot--' + dot : ''}"></span>\` +
      \`<b>\${deviceId}</b><span>\${state.switchOn ? '合闸' : '分闸'}</span></div>\`
    );
  }

  // ────────────────────────────────────────────────────────────────
  // 状态 → 表现
  // ────────────────────────────────────────────────────────────────
  function applyPose() {
    if (switchPivot) switchPivot.rotation.x = anim.sw * THREE.MathUtils.degToRad(55);
    if (knobPivot) knobPivot.rotation.z = -THREE.MathUtils.degToRad(anim.knob * 270);
  }

  function applyEmissive() {
    const cfg = ALARM_COLORS[state.alarm] || ALARM_COLORS.normal;
    if (!lampMat) return;
    _tmpColor.setHex(cfg.color);
    lampMat.emissive.copy(_tmpColor);
    let intensity = cfg.intensity;
    if (state.alarm === 'fault') {
      intensity = cfg.intensity * (0.25 + 0.75 * (Math.sin(anim.blink * 9) > 0 ? 1 : 0));
    } else if (state.alarm === 'warn') {
      intensity = cfg.intensity * (0.65 + 0.35 * Math.sin(anim.blink * 4));
    }
    lampMat.emissiveIntensity = intensity;
  }

  function applyState(instant) {
    anim.swTarget = state.switchOn ? 0 : 1;
    // 发光表现与姿态无关，指令到达即生效；后续闪烁由 update(dt) 继续驱动
    applyEmissive();

    if (instant) {
      anim.sw = anim.swTarget;
      anim.knob = anim.knobTarget;
      applyPose();
      refreshLabel();
    }
  }

  // ────────────────────────────────────────────────────────────────
  // 回执：动画收敛后携带原 cmdId 上报 device.stateChanged
  // ────────────────────────────────────────────────────────────────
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

  // ────────────────────────────────────────────────────────────────
  // 插件接口
  // ────────────────────────────────────────────────────────────────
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
      if (typeof p.switchOn === 'boolean') state.switchOn = p.switchOn;
      if (p.alarm) state.alarm = p.alarm;

      applyState(true);
      ctx.log('info', \`设备就绪 \${deviceId} @ \${slot ? slot.slotId : '原点'}\`);
    },

    update(dt) {
      anim.blink += dt;
      let moving = false;

      if (Math.abs(anim.sw - anim.swTarget) > 0.0005) {
        const step = dt / 0.35;
        anim.sw = anim.sw < anim.swTarget
          ? Math.min(anim.sw + step, anim.swTarget)
          : Math.max(anim.sw - step, anim.swTarget);
        moving = true;
      }
      if (Math.abs(anim.knob - anim.knobTarget) > 0.0005) {
        const step = dt / 0.18;
        anim.knob = anim.knob < anim.knobTarget
          ? Math.min(anim.knob + step, anim.knobTarget)
          : Math.max(anim.knob - step, anim.knobTarget);
        moving = true;
      }

      if (moving) applyPose();

      // 告警闪烁：仅在非 normal 时逐帧驱动
      if (state.alarm !== 'normal') applyEmissive();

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

      // seq 校验：丢弃过期乱序包。
      // 注意：重连快照是「权威终态」，必须无条件接受，不得因 seq 较小而丢弃。
      const isSnapshot = instant === true && cmd.source === 'logic';
      if (!isSnapshot && cmd.seq !== undefined && cmd.seq !== null) {
        if (cmd.seq <= lastSeq) {
          ctx?.log('warn', \`丢弃过期指令 seq=\${cmd.seq} <= \${lastSeq}\`);
          return;
        }
        lastSeq = cmd.seq;
      } else if (cmd.seq !== undefined && cmd.seq !== null) {
        lastSeq = Math.max(lastSeq, cmd.seq);
      }

      let handled = false;

      if (cmd.type === MsgType.DEVICE_SET_STATE) {
        const st = p.states || {};
        for (const k of Object.keys(st)) {
          if (k in state) { state[k] = st[k]; handled = true; }
        }
      } else if (cmd.type === MsgType.DEVICE_EXEC) {
        const params = p.params || {};
        switch (p.action) {
          case 'setSwitch':
            state.switchOn = !!params.on;
            handled = true;
            break;
          case 'setAlarm':
            state.alarm = params.level || 'normal';
            handled = true;
            break;
          default:
            ctx?.log('warn', \`未知动作 \${p.action}\`);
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
      // 释放实例级材质 / 贴图 / 标签 / 定时器
      for (const m of owned.mats) m.dispose();
      for (const t of owned.textures) t.dispose();
      for (const l of owned.labels) l.dispose();
      for (const t of owned.timers) clearTimeout(t);
      owned.mats.length = 0;
      owned.textures.length = 0;
      owned.labels.length = 0;
      owned.timers.length = 0;

      // 归还共享资源（末实例卸载时真正 dispose，保证显存增量归零）
      for (const k of shared.geos) relGeo(k);
      for (const k of shared.mats) relMat(k);
      shared.geos.length = 0;
      shared.mats.length = 0;

      if (group) {
        group.removeFromParent();
        group.clear();
      }

      lampMat = null;
      switchPivot = null;
      knobPivot = null;
      statusLabel = null;
      pendingCmds = [];
      ctx = null;
      group = null;
    }
  };
}
`;

const README = `# ${label}（${name}）

独立设备插件。通过 \`@twin/sdk\` 契约接入微内核底座，不依赖任何其他插件。

## 开发

\`\`\`bash
# 在仓库根目录
npm run dev:device      # 只起 kernel 宿主 + 本插件服务
\`\`\`

打开 Sandbox（把 \`<name>\` 换成实际插件名）：

\`\`\`
http://127.0.0.1:38900/?debug=device&url=http://127.0.0.1:38902/${name}/v1/index.js
\`\`\`

Sandbox 会按 \`meta\` 自动生成视角按钮、动作按钮、拖拽滑块与状态监视面板。

## 发布前必过 Quality Gate

在 Sandbox 面板底部点「▶ 一键体检」，以下硬指标必须全绿：

| 检查项 | 要求 |
| --- | --- |
| 三角面数 | ≤ 120,000 |
| DrawCall | ≤ 60 |
| 贴图最大尺寸 | ≤ 2048px |
| 贴图显存 | ≤ 16 MB |
| 违规实时光源 | 0 个（告警灯用 emissive，不加 PointLight/SpotLight） |
| 直接操作 DOM | 0 处（标签走 \`ctx.ui.createAnchorLabel()\`） |
| update(dt) 耗时 | avg ≤ 2ms |
| 卸载后显存增量 | geometries / textures 增量必须为 0 |

## 红线清单

- 不写 Raycaster（拾取归 Interaction 插件）
- 不私加实时动态光源
- 不直接碰 DOM
- 不调用其他设备
- 不做业务裁决（只把权威状态演出来）
- 不私自开 \`requestAnimationFrame\`
- \`update(dt)\` 中不 \`new\` 对象
- 跨层只传 JSON，不传 Three.js 实例

## 版本发布

路径即版本：\`plugins/device/${name}/v2/index.js\`。
改版本号时同步更新 \`meta.version\`；若依赖的 three 版本变化，一并改 \`meta.engineCompatibility\`。
`;

async function exists(p) {
  try { await access(p); return true; } catch { return false; }
}

if (await exists(outDir)) {
  console.error(`❌ 目标已存在：${outDir}`);
  console.error('   如需新建版本，请指定 --dir 或手动建 v2 目录。');
  process.exit(1);
}

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, 'index.js'), TEMPLATE, 'utf8');
await writeFile(join(outDir, 'README.md'), README, 'utf8');

console.log('✅ 设备插件骨架已生成');
console.log('');
console.log(`   插件目录  ${outDir}`);
console.log(`   入口文件  ${join(outDir, 'index.js')}`);
console.log('');
console.log('下一步：');
console.log('  1) npm run dev:device');
console.log(`  2) 打开 http://127.0.0.1:38900/?debug=device&url=http://127.0.0.1:38902/${name}/v1/index.js`);
console.log('  3) 按 TODO 填真实部件与动作，跑 Quality Gate 全绿后入库');
