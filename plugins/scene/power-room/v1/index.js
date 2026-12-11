/**
 * 场景插件：10kV 配电室（极简空机房）
 * 严格边界：只负责建筑壳体、地面、基础灯光与锚点槽位导出；
 *           不包含可交互设备本体，不写射线检测，不做业务裁决。
 */

import * as THREE from 'three';
import { SLOT_PREFIX, Layers, MsgType } from '@twin/sdk';

export const meta = {
  type: 'scene',
  name: 'power-room',
  version: '1.0.0',
  label: '10kV 配电室（空机房）',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  // 场景自身的观察视角
  viewpoints: {
    overview: { position: [0, 6.5, 9.5], target: [0, 1.0, 0] },
    aisle: { position: [0, 1.7, 4.5], target: [0, 1.2, -1] }
  },
  capabilities: {
    actions: [
      {
        id: 'setLighting',
        label: '照明模式切换',
        params: { mode: { type: 'enum', values: ['normal', 'emergency'] } }
      }
    ],
    states: {
      lighting: { type: 'string', label: '照明模式' }
    }
  }
};

// 房间尺寸（1 单位 = 1 米）
const ROOM = { w: 9, d: 7, h: 3.6 };

export function createPlugin() {
  /** @type {THREE.Group|null} */
  let root = null;
  let ctxRef = null;
  let slots = [];
  let lighting = null;
  const disposables = [];
  let state = { lighting: 'normal' };
  let emergencyMix = 0; // 0=正常 1=应急
  let targetMix = 0;

  const track = (x) => { disposables.push(x); return x; };

  function buildShell(group) {
    const { w, d, h } = ROOM;
    const mats = {
      floor: track(new THREE.MeshStandardMaterial({ color: 0x3a3f47, roughness: 0.82, metalness: 0.0 })),
      wall: track(new THREE.MeshStandardMaterial({ color: 0x8b929b, roughness: 0.9, metalness: 0.0 })),
      ceiling: track(new THREE.MeshStandardMaterial({ color: 0x6f757d, roughness: 0.95, metalness: 0.0 })),
      stripe: track(new THREE.MeshStandardMaterial({ color: 0xd4a017, roughness: 0.6, metalness: 0.0 })),
      duct: track(new THREE.MeshStandardMaterial({ color: 0x9aa3ad, roughness: 0.35, metalness: 0.85 }))
    };

    // 地面
    const floorGeo = track(new THREE.PlaneGeometry(w, d));
    floorGeo.rotateX(-Math.PI / 2);
    const floor = new THREE.Mesh(floorGeo, mats.floor);
    floor.name = 'room_floor';
    floor.receiveShadow = true;
    floor.layers.set(Layers.STATIC);
    group.add(floor);

    // 墙体（后墙 + 左右侧墙，前侧敞开便于观察）
    const backGeo = track(new THREE.PlaneGeometry(w, h));
    const back = new THREE.Mesh(backGeo, mats.wall);
    back.name = 'room_wall_back';
    back.position.set(0, h / 2, -d / 2);
    back.receiveShadow = true;
    back.layers.set(Layers.STATIC);
    group.add(back);

    const sideGeo = track(new THREE.PlaneGeometry(d, h));
    const left = new THREE.Mesh(sideGeo, mats.wall);
    left.name = 'room_wall_left';
    left.position.set(-w / 2, h / 2, 0);
    left.rotation.y = Math.PI / 2;
    left.receiveShadow = true;
    left.layers.set(Layers.STATIC);
    group.add(left);

    const right = new THREE.Mesh(sideGeo, mats.wall);
    right.name = 'room_wall_right';
    right.position.set(w / 2, h / 2, 0);
    right.rotation.y = -Math.PI / 2;
    right.receiveShadow = true;
    right.layers.set(Layers.STATIC);
    group.add(right);

    // 顶棚
    const ceilGeo = track(new THREE.PlaneGeometry(w, d));
    ceilGeo.rotateX(Math.PI / 2);
    const ceil = new THREE.Mesh(ceilGeo, mats.ceiling);
    ceil.name = 'room_ceiling';
    ceil.position.y = h;
    ceil.layers.set(Layers.STATIC);
    group.add(ceil);

    // 墙脚黄色警示带（贴花式薄板，非交互）
    const stripeGeo = track(new THREE.PlaneGeometry(w, 0.12));
    const stripe = new THREE.Mesh(stripeGeo, mats.stripe);
    stripe.name = 'room_stripe';
    stripe.position.set(0, 0.06, -d / 2 + 0.002);
    stripe.layers.set(Layers.STATIC);
    group.add(stripe);

    // 顶部桥架（静态陈设）
    const ductGeo = track(new THREE.BoxGeometry(w - 1.2, 0.12, 0.5));
    const duct = new THREE.Mesh(ductGeo, mats.duct);
    duct.name = 'room_cable_tray';
    duct.position.set(0, h - 0.45, -0.6);
    duct.castShadow = true;
    duct.layers.set(Layers.STATIC);
    group.add(duct);

    return { floorGeo, backGeo, sideGeo, ceilGeo, stripeGeo, ductGeo };
  }

  /**
   * 埋入锚点空节点（3D 磁吸基准）。
   * 命名必须以 slot_ 开头；落地设备 y = 0。
   */
  function buildSlots(group) {
    const defs = [
      { slotId: 'slot_cab_01', position: [-1.4, 0, 0], rotationY: 0 },
      { slotId: 'slot_cab_02', position: [1.4, 0, 0], rotationY: 0 }
    ];
    slots = defs.map((def) => {
      const node = new THREE.Object3D();
      node.name = def.slotId;
      node.position.fromArray(def.position);
      node.rotation.y = def.rotationY;
      node.userData = { slot: true, mount: 'floor', bounds: [0.8, 2.0, 0.8] };
      group.add(node);
      return {
        slotId: def.slotId,
        position: node.position.toArray(),
        quaternion: node.quaternion.toArray(),
        bounds: node.userData.bounds,
        mount: 'floor'
      };
    });
  }

  /**
   * 基础灯光环境。
   * 场景插件是唯一允许申请动态光源的角色，且必须走 ctx.lighting 受限配额。
   */
  function buildLighting(group) {
    const main = new THREE.DirectionalLight(0xffffff, 2.4);
    main.name = 'room_key_light';
    main.position.set(3.5, 6, 4.5);
    main.castShadow = true;
    main.shadow.mapSize.set(2048, 2048);
    main.shadow.camera.near = 0.5;
    main.shadow.camera.far = 25;
    const s = 7;
    main.shadow.camera.left = -s;
    main.shadow.camera.right = s;
    main.shadow.camera.top = s;
    main.shadow.camera.bottom = -s;
    main.shadow.bias = -0.0004;
    main.shadow.normalBias = 0.02;
    main.userData.kernelGranted = true;
    group.add(main);

    // 应急照明：平时强度为 0，收到 scene.exec 后淡入
    const emerg = new THREE.PointLight(0xff5533, 0, 12, 1.6);
    emerg.name = 'room_emergency_light';
    emerg.position.set(0, 2.6, 1.2);
    emerg.userData.kernelGranted = true;
    group.add(emerg);

    // 天花灯带（自发光材质，不占光源配额）
    const lampGeo = track(new THREE.BoxGeometry(2.2, 0.05, 0.18));
    const lampMat = track(new THREE.MeshStandardMaterial({
      color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 2.4, roughness: 0.4
    }));
    const lamps = [];
    for (const x of [-2.4, 2.4]) {
      const lamp = new THREE.Mesh(lampGeo, lampMat);
      lamp.name = `room_lamp_${x < 0 ? 'l' : 'r'}`;
      lamp.position.set(x, ROOM.h - 0.03, 0.6);
      lamp.layers.set(Layers.STATIC);
      group.add(lamp);
      lamps.push(lamp);
    }

    // 应急指示牌
    const exitGeo = track(new THREE.BoxGeometry(0.5, 0.2, 0.03));
    const exitMat = track(new THREE.MeshStandardMaterial({
      color: 0x0a2a12, emissive: 0x22ff66, emissiveIntensity: 1.2, roughness: 0.5
    }));
    const exitSign = new THREE.Mesh(exitGeo, exitMat);
    exitSign.name = 'room_exit_sign';
    exitSign.position.set(0, 2.6, -ROOM.d / 2 + 0.02);
    exitSign.layers.set(Layers.STATIC);
    group.add(exitSign);

    return { main, emerg, lampMat, exitMat };
  }

  return {
    async mount(ctx, config) {
      ctxRef = ctx;
      root = ctx.group;
      buildShell(root);
      buildSlots(root);
      lighting = buildLighting(root);

      // 申请动态光源配额（唯一合法途径）
      for (const l of [lighting.main, lighting.emerg]) {
        const r = ctx.lighting.request(l);
        if (!r.ok) ctx.log('warn', `光源配额申请失败：${r.reason}`);
      }

      const init = config?.params?.lighting || 'normal';
      state.lighting = init;
      targetMix = init === 'emergency' ? 1 : 0;
      emergencyMix = targetMix;
      this._applyLighting(emergencyMix);

      ctx.log('info', `场景就绪，${slots.length} 个锚点，照明=${state.lighting}`);
    },

    _applyLighting(mix) {
      if (!lighting) return;
      // 正常光 → 应急暗光
      lighting.main.intensity = THREE.MathUtils.lerp(2.4, 0.35, mix);
      lighting.emerg.intensity = THREE.MathUtils.lerp(0, 18, mix);
      lighting.lampMat.emissiveIntensity = THREE.MathUtils.lerp(2.4, 0.15, mix);
      lighting.exitMat.emissiveIntensity = THREE.MathUtils.lerp(1.2, 3.2, mix);
      if (ctxRef) {
        ctxRef.scene.environmentIntensity = THREE.MathUtils.lerp(0.55, 0.22, mix);
      }
    },

    /** 导出标准锚点表（3D 磁吸基准） */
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
        this._applyLighting(emergencyMix);
      }
    },

    onCommand(cmd) {
      const p = cmd.payload || {};
      if (cmd.type === MsgType.SCENE_EXEC && p.action === 'setLighting') {
        const mode = p.params?.mode || 'normal';
        state.lighting = mode;
        targetMix = mode === 'emergency' ? 1 : 0;
        if (p.instant) {
          emergencyMix = targetMix;
          this._applyLighting(emergencyMix);
        }
        ctxRef?.bus.publish({
          type: 'scene.stateChanged',
          source: `scene:${meta.name}`,
          cmdId: cmd.cmdId || null,
          seq: cmd.seq ?? null,
          payload: { sceneId: meta.name, states: { lighting: state.lighting } }
        });
        ctxRef?.log('info', `照明切换 → ${mode}${p.instant ? ' (instant)' : ''}`);
      }
    },

    unmount() {
      for (const l of [lighting?.main, lighting?.emerg]) {
        if (l) {
          ctxRef?.lighting.release(l);
          if (l.shadow?.map) l.shadow.map.dispose();
          l.dispose?.();
        }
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
    }
  };
}
