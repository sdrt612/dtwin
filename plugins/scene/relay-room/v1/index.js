/**
 * 场景插件 2：继保小室（验证「跨场景零改动复用」）。
 * 同一批设备插件只需修改 manifest.json 的 scene URL，
 * 即可自动吸附到新房间的锚点，尺寸、朝向、光照表现与交互完全正常。
 *
 * 锚点命名故意与配电室不同（slot_relay_a / slot_relay_b），
 * 但设备配置里的 slotId 在对应 manifest 中同步修改即可，设备插件本身零改动。
 */

import * as THREE from 'three';
import { Layers, MsgType } from '@twin/sdk';

export const meta = {
  type: 'scene',
  name: 'relay-room',
  version: '1.0.0',
  label: '继保小室（第二场景，验证复用）',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  viewpoints: {
    overview: { position: [2.5, 4.2, 6.5], target: [0, 1.0, 0] },
    corner: { position: [-3.2, 2.2, 3.4], target: [0, 1.1, 0] }
  },
  capabilities: {
    actions: [
      {
        id: 'setLighting',
        label: '照明模式切换',
        params: { mode: { type: 'enum', values: ['normal', 'emergency'] } }
      }
    ],
    states: { lighting: { type: 'string', label: '照明模式' } }
  }
};

const ROOM = { w: 7.5, d: 5.5, h: 3.2 };

export function createPlugin() {
  let ctxRef = null;
  let root = null;
  let slots = [];
  let lighting = null;
  let state = { lighting: 'normal' };
  let mix = 0;
  let target = 0;
  const disposables = [];
  const track = (x) => { disposables.push(x); return x; };

  function buildShell(group) {
    const { w, d, h } = ROOM;
    // 暖色调环氧地坪，与配电室形成明显视觉差异
    const floorMat = track(new THREE.MeshStandardMaterial({ color: 0x4a5248, roughness: 0.7, metalness: 0.0 }));
    const wallMat = track(new THREE.MeshStandardMaterial({ color: 0xa8a49c, roughness: 0.92, metalness: 0.0 }));
    const ceilMat = track(new THREE.MeshStandardMaterial({ color: 0x7c7a76, roughness: 0.95, metalness: 0.0 }));
    const skirtMat = track(new THREE.MeshStandardMaterial({ color: 0x2f5d50, roughness: 0.6, metalness: 0.0 }));

    const floorGeo = track(new THREE.PlaneGeometry(w, d));
    floorGeo.rotateX(-Math.PI / 2);
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.name = 'relay_floor';
    floor.receiveShadow = true;
    floor.layers.set(Layers.STATIC);
    group.add(floor);

    const backGeo = track(new THREE.PlaneGeometry(w, h));
    const back = new THREE.Mesh(backGeo, wallMat);
    back.name = 'relay_wall_back';
    back.position.set(0, h / 2, -d / 2);
    back.receiveShadow = true;
    back.layers.set(Layers.STATIC);
    group.add(back);

    const sideGeo = track(new THREE.PlaneGeometry(d, h));
    for (const [name, x, ry] of [['left', -w / 2, Math.PI / 2], ['right', w / 2, -Math.PI / 2]]) {
      const m = new THREE.Mesh(sideGeo, wallMat);
      m.name = `relay_wall_${name}`;
      m.position.set(x, h / 2, 0);
      m.rotation.y = ry;
      m.receiveShadow = true;
      m.layers.set(Layers.STATIC);
      group.add(m);
    }

    const ceilGeo = track(new THREE.PlaneGeometry(w, d));
    ceilGeo.rotateX(Math.PI / 2);
    const ceil = new THREE.Mesh(ceilGeo, ceilMat);
    ceil.name = 'relay_ceiling';
    ceil.position.y = h;
    ceil.layers.set(Layers.STATIC);
    group.add(ceil);

    // 绿色墙裙
    const skirtGeo = track(new THREE.PlaneGeometry(w, 0.9));
    const skirt = new THREE.Mesh(skirtGeo, skirtMat);
    skirt.name = 'relay_skirt';
    skirt.position.set(0, 0.45, -d / 2 + 0.002);
    skirt.layers.set(Layers.STATIC);
    group.add(skirt);

    // 观察窗（自发光，模拟户外天光）
    const winGeo = track(new THREE.PlaneGeometry(2.4, 1.1));
    const winMat = track(new THREE.MeshStandardMaterial({
      color: 0x1a2a3a, emissive: 0x7fb2e5, emissiveIntensity: 1.4, roughness: 0.2
    }));
    const win = new THREE.Mesh(winGeo, winMat);
    win.name = 'relay_window';
    win.position.set(-w / 2 + 0.002, 1.9, 0);
    win.rotation.y = Math.PI / 2;
    win.layers.set(Layers.STATIC);
    group.add(win);

    return { winMat };
  }

  function buildSlots(group) {
    const defs = [
      { slotId: 'slot_relay_a', position: [-1.1, 0, -0.3], rotationY: 0 },
      { slotId: 'slot_relay_b', position: [1.1, 0, -0.3], rotationY: 0 }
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

  function buildLighting(group, shell) {
    const main = new THREE.DirectionalLight(0xfff4e0, 2.2);
    main.name = 'relay_key_light';
    main.position.set(-3, 5.5, 4);
    main.castShadow = true;
    main.shadow.mapSize.set(2048, 2048);
    main.shadow.camera.near = 0.5;
    main.shadow.camera.far = 22;
    const s = 6;
    main.shadow.camera.left = -s;
    main.shadow.camera.right = s;
    main.shadow.camera.top = s;
    main.shadow.camera.bottom = -s;
    main.shadow.bias = -0.0004;
    main.shadow.normalBias = 0.02;
    main.userData.kernelGranted = true;
    group.add(main);

    const emerg = new THREE.PointLight(0xff5533, 0, 10, 1.6);
    emerg.name = 'relay_emergency_light';
    emerg.position.set(0, 2.4, 1.0);
    emerg.userData.kernelGranted = true;
    group.add(emerg);

    return { main, emerg, winMat: shell.winMat };
  }

  return {
    async mount(ctx, config) {
      ctxRef = ctx;
      root = ctx.group;
      const shell = buildShell(root);
      buildSlots(root);
      lighting = buildLighting(root, shell);

      for (const l of [lighting.main, lighting.emerg]) {
        const r = ctx.lighting.request(l);
        if (!r.ok) ctx.log('warn', `光源配额申请失败：${r.reason}`);
      }

      const init = config?.params?.lighting || 'normal';
      state.lighting = init;
      target = init === 'emergency' ? 1 : 0;
      mix = target;
      this._apply(mix);
      ctx.log('info', `继保小室就绪，${slots.length} 个锚点`);
    },

    _apply(m) {
      if (!lighting) return;
      lighting.main.intensity = THREE.MathUtils.lerp(2.2, 0.3, m);
      lighting.emerg.intensity = THREE.MathUtils.lerp(0, 16, m);
      lighting.winMat.emissiveIntensity = THREE.MathUtils.lerp(1.4, 0.25, m);
      if (ctxRef) ctxRef.scene.environmentIntensity = THREE.MathUtils.lerp(0.55, 0.22, m);
    },

    getSlots() {
      return slots.map((s) => ({ ...s }));
    },

    update(dt) {
      if (!lighting) return;
      if (Math.abs(mix - target) > 0.001) {
        const step = dt / 0.6;
        mix = mix < target ? Math.min(mix + step, target) : Math.max(mix - step, target);
        this._apply(mix);
      }
    },

    onCommand(cmd) {
      const p = cmd.payload || {};
      if (cmd.type === MsgType.SCENE_EXEC && p.action === 'setLighting') {
        const mode = p.params?.mode || 'normal';
        state.lighting = mode;
        target = mode === 'emergency' ? 1 : 0;
        if (p.instant) { mix = target; this._apply(mix); }
        ctxRef?.bus.publish({
          type: 'scene.stateChanged',
          source: `scene:${meta.name}`,
          cmdId: cmd.cmdId || null,
          seq: cmd.seq ?? null,
          payload: { sceneId: meta.name, states: { lighting: state.lighting } }
        });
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
      for (const d of disposables) d?.dispose?.();
      disposables.length = 0;
      if (root) {
        root.traverse((o) => {
          if (o.geometry) o.geometry.dispose();
          if (o.material) {
            const ms = Array.isArray(o.material) ? o.material : [o.material];
            ms.forEach((m) => m.dispose());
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
