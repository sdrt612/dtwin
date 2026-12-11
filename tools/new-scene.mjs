/**
 * 场景插件脚手架生成器
 *
 * 用法：
 *   node tools/new-scene.mjs <name> [--label="中文名"] [--dir=<输出目录>]
 *   node tools/new-scene.mjs outdoor-yard --label="户外配电场地"
 *
 * 生成 plugins/scene/<name>/v1/index.js —— 一份可直接运行的空场景骨架，
 * 内含：建筑壳体、锚点槽位、受限光源配额、照明模式切换、完整卸载。
 *
 * 场景与设备的契约差异（脚手架已按此生成）：
 *   - 必须实现 getSlots() 导出锚点表（3D 磁吸基准）
 *   - 是唯一允许申请动态光源的角色，必须走 ctx.lighting.request() 受限配额
 *   - 不包含可交互设备本体、不写射线检测、不做业务裁决
 */

import { mkdir, writeFile, access } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
const name = args.find((a) => !a.startsWith('--'));
if (!name) {
  console.error('用法：node tools/new-scene.mjs <name> [--label="中文名"] [--dir=<输出目录>]');
  console.error('示例：node tools/new-scene.mjs outdoor-yard --label="户外配电场地"');
  process.exit(1);
}
if (!/^[a-z][a-z0-9-]*$/.test(name)) {
  console.error('❌ 场景名只能是小写字母、数字与连字符，且以字母开头');
  process.exit(1);
}

const opt = Object.fromEntries(
  args.filter((a) => a.startsWith('--')).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.slice(2), true] : [a.slice(2, i), a.slice(i + 1)];
  })
);

const label = opt.label || name;
const outRoot = resolve(opt.dir || join(ROOT, 'plugins/scene'));
const outDir = join(outRoot, name, 'v1');
const outFile = join(outDir, 'index.js');

try {
  await access(outFile);
  console.error(`❌ 已存在：${outFile}`);
  process.exit(1);
} catch (e) {
  // 不存在，继续
}

await mkdir(outDir, { recursive: true });

const src = `/**
 * 场景插件：${label}
 *
 * 严格边界：
 *   ✓ 只负责建筑壳体、地面、基础灯光与锚点槽位导出
 *   ✗ 不包含可交互设备本体（设备是独立插件）
 *   ✗ 不写射线检测（交互插件的职责）
 *   ✗ 不做业务裁决（逻辑服务的职责）
 *   ✗ 动态光源必须走 ctx.lighting.request() 受限配额（场景是唯一合法角色）
 */

import * as THREE from 'three';
import { SLOT_PREFIX, Layers, MsgType } from '@twin/sdk';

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

  // 表现态与动画插值
  const state = { lighting: 'normal' };
  let emergencyMix = 0;  // 0 = 正常光，1 = 应急光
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
        // instant：跳过过渡动画，直接落位（重连同步用）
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
      // 彻底释放几何体 / 材质 / 贴图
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

await writeFile(outFile, src, 'utf8');

const port = 38901;
const rel = outFile.replace(ROOT, '.').replace(/\\\\/g, '/');
console.log(`✅ 已生成场景插件：${rel}`);
console.log('');
console.log('下一步：');
console.log(`  1. 起服务          npm run dev`);
console.log(`  2. 独立调试        http://127.0.0.1:38900/?debug=scene&url=http://127.0.0.1:${port}/${name}/v1/index.js`);
console.log(`  3. 场景体检        node tools/check-scene.mjs http://127.0.0.1:${port}/${name}/v1/index.js`);
console.log(`  4. 改完刷新即可    场景是纯 ESM 零构建，改完刷浏览器就生效`);
console.log('');
console.log('要改的地方（都在文件顶部常量区）：');
console.log('  · ROOM          房间尺寸（米）');
console.log('  · SLOT_DEFS     锚点位置与朝向——这是设备磁吸的基准');
console.log('  · viewpoints    场景观察视角');
console.log('  · buildShell()  建筑壳体（地面/墙/装饰）');
console.log('');
console.log('红线提醒：');
console.log('  · 场景不包含可交互设备（设备是独立插件）');
console.log('  · 动态光源必须走 ctx.lighting.request()，不能直接 scene.add(light)');
console.log('  · 不要写 Raycaster（交互插件的职责）');
console.log('  · unmount() 必须归还光源配额并释放全部几何体/材质');
