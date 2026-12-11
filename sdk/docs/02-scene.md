# 场景插件契约

场景插件负责**建筑壳体、基础灯光、导出锚点**。锚点是设备磁吸的基准。

---

## 与设备的关键差异

| | 设备插件 | 场景插件 |
| --- | --- | --- |
| 必实现 | `mount` / `update` / `onCommand` / `unmount` | 额外**必须**有 `getSlots()` |
| 动态光源 | 禁止 | **唯一合法角色**，走 `ctx.lighting.request()` |
| 交互部件 | `tagInteractive()` 打标 | 不得包含 |
| 磁吸基准 | 被动接受 slot | **主动导出** slot 表 |

---

## 最小可用场景

```js
import * as THREE from 'three';
import { Layers } from '@twin/sdk';

export const meta = {
  type: 'scene',
  name: 'my-room',
  version: '1.0.0',
  label: '我的机房',
  engineCompatibility: { sdk: '^1.0.0', three: '>=0.165.0 <0.175.0' },
  viewpoints: {
    overview: { position: [0, 6.5, 9.5], target: [0, 1.0, 0] }
  },
  capabilities: {
    actions: [{ id: 'setLighting', label: '照明切换', params: { mode: { type: 'enum', values: ['normal', 'emergency'] } } }],
    states: { lighting: { type: 'string', label: '照明模式' } }
  }
};

const SLOT_DEFS = [
  { slotId: 'slot_cab_01', position: [-1.4, 0, 0], rotationY: 0, bounds: [0.8, 2.0, 0.8] },
  { slotId: 'slot_cab_02', position: [1.4, 0, 0], rotationY: 0, bounds: [0.8, 2.0, 0.8] }
];

export function createPlugin() {
  let ctx = null, root = null, slots = [];
  const disposables = [];

  return {
    async mount(_ctx) {
      ctx = _ctx;
      root = ctx.group;

      // 地面
      const floorGeo = new THREE.PlaneGeometry(9, 7);
      floorGeo.rotateX(-Math.PI / 2);
      disposables.push(floorGeo);
      const floorMat = new THREE.MeshStandardMaterial({ color: 0x2b3138, roughness: 0.85 });
      disposables.push(floorMat);
      const floor = new THREE.Mesh(floorGeo, floorMat);
      floor.name = 'room_floor';
      floor.receiveShadow = true;
      floor.layers.set(Layers.STATIC);
      root.add(floor);

      // 主照明（走配额）
      const main = new THREE.DirectionalLight(0xffffff, 2.4);
      main.name = 'room_main_light';
      main.position.set(3, 6, 4);
      main.castShadow = true;
      root.add(main);
      const r = ctx.lighting.request(main);
      if (!r.ok) ctx.log('warn', `光源配额申请失败：${r.reason}`);

      // 锚点
      slots = SLOT_DEFS.map((def) => {
        const node = new THREE.Object3D();
        node.name = def.slotId;
        node.position.fromArray(def.position);
        node.rotation.y = def.rotationY || 0;
        node.userData = { slot: true, mount: 'floor', bounds: def.bounds };
        root.add(node);
        return {
          slotId: def.slotId,
          position: node.position.toArray(),
          quaternion: node.quaternion.toArray(),
          bounds: def.bounds,
          mount: 'floor'
        };
      });
    },

    /** 必须实现：导出锚点表 */
    getSlots() {
      return slots.map((s) => ({ ...s }));
    },

    update() {},

    onCommand(cmd) {
      // 处理 scene.exec
    },

    unmount() {
      for (const d of disposables) {
        if (d && typeof d.dispose === 'function') d.dispose();
      }
      disposables.length = 0;
      ctx?.lighting.release(main);
      if (root) { root.removeFromParent(); root.clear(); }
      slots = [];
      ctx = null;
      root = null;
    }
  };
}
```

> 完整版（含照明过渡、应急灯、阴影配置）用 `node tools/new-plugin.mjs scene <name>` 生成。

---

## getSlots() — 场景的核心职责

```js
getSlots() {
  return slots.map((s) => ({ ...s }));
}
```

返回的每个锚点：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `slotId` | string | **必须以 `slot_` 开头** |
| `position` | number[3] | 设备落脚点（地面 y=0） |
| `quaternion` | number[4] | 朝向 |
| `bounds` | number[3] | 占位盒尺寸 `[w, h, d]`，装配台画磁吸预览用 |
| `mount` | string | `'floor'` / `'wall'` / `'ceiling'` |

### 锚点必须真的在场景里

内核会校验锚点表与场景节点一致：

```js
const node = new THREE.Object3D();
node.name = def.slotId;              // 名字必须等于 slotId
node.position.fromArray(def.position);
node.rotation.y = def.rotationY;
root.add(node);                       // 必须真的加进场景
```

### 锚点不得重叠

两台设备不能磁吸到同一位置，体检要求间距 > 0.3 m。

---

## 光源配额

场景是**唯一允许申请动态光源**的角色，但必须走受限配额：

```js
const main = new THREE.DirectionalLight(0xffffff, 2.4);
main.name = 'room_main_light';
main.castShadow = true;
root.add(main);

const r = ctx.lighting.request(main);
if (!r.ok) ctx.log('warn', `光源配额申请失败：${r.reason}`);
```

### 不得绕过配额

```js
// ✗ 错误：直接加到 scene，绕过配额
ctx.scene.add(new THREE.PointLight());

// ✓ 正确：加到自己的 group，再申请配额
root.add(light);
ctx.lighting.request(light);
```

### 投影光源不超过 1 个

阴影贴图很贵，只允许主照明投影。

### 归还配额

```js
unmount() {
  ctx?.lighting.release(light);
  if (light.shadow?.map) light.shadow.map.dispose();
  light.dispose?.();
}
```

---

## 照明模式切换

场景通常需要「正常 / 应急」两种照明。用插值做平滑过渡：

```js
const state = { lighting: 'normal' };
let emergencyMix = 0;   // 0 = 正常光，1 = 应急光
let targetMix = 0;

function applyLighting(mix) {
  lighting.main.intensity = THREE.MathUtils.lerp(2.4, 0.35, mix);
  lighting.emerg.intensity = THREE.MathUtils.lerp(0, 18, mix);
  ctx.scene.environmentIntensity = THREE.MathUtils.lerp(0.55, 0.22, mix);
}

// update(dt) 里推进过渡
update(dt) {
  if (Math.abs(emergencyMix - targetMix) > 0.001) {
    const step = dt / 0.6;
    emergencyMix = emergencyMix < targetMix
      ? Math.min(emergencyMix + step, targetMix)
      : Math.max(emergencyMix - step, targetMix);
    applyLighting(emergencyMix);
  }
}

// onCommand 里响应指令
onCommand(cmd) {
  const p = cmd.payload || {};
  if (cmd.type === MsgType.SCENE_EXEC && p.action === 'setLighting') {
    const mode = p.params?.mode || 'normal';
    state.lighting = mode;
    targetMix = mode === 'emergency' ? 1 : 0;
    if (p.instant) {           // 快照：跳过过渡直接落位
      emergencyMix = targetMix;
      applyLighting(emergencyMix);
    }
    ctx?.bus.publish({
      type: 'scene.stateChanged',
      source: `scene:${meta.name}`,
      cmdId: cmd.cmdId || null,
      seq: cmd.seq ?? null,
      payload: { sceneId: meta.name, states: { lighting: state.lighting } }
    });
  }
}
```

---

## 墙体渲染技巧

用背面渲染，这样从外面看是透明的，方便观察室内：

```js
const wallMat = new THREE.MeshStandardMaterial({
  color: 0x39414a,
  roughness: 0.9,
  side: THREE.BackSide      // 关键
});
const boxGeo = new THREE.BoxGeometry(w, h, d);
boxGeo.translate(0, h / 2, 0);
const shell = new THREE.Mesh(boxGeo, wallMat);
shell.receiveShadow = true;
shell.layers.set(Layers.STATIC);
root.add(shell);
```

---

## 性能预算

| 指标 | 上限 |
| --- | --- |
| 三角面数 | 60,000 |
| 动态光源数 | 配额内（通常 4） |
| 投影光源数 | 1 |
| 可交互部件 | **0**（场景不含交互部件） |

---

## 调试

```bash
node tools/new-plugin.mjs scene my-room --label="我的机房"
node start.mjs
# 打开 http://127.0.0.1:38900/?debug=scene&url=http://127.0.0.1:38901/my-room/v1/index.js
```

Sandbox 会自动：
- 渲染锚点占位盒（线框 + 坐标轴 + 朝向箭头 + 标签）
- 列出锚点槽位并做合法性校验
- 按 `viewpoints` 生成视角切换
- 按 `actions` / `states` 生成控件
- 提供一键体检

---

## 检查清单

- [ ] `meta.type === 'scene'`
- [ ] **实现了 `getSlots()`**
- [ ] 锚点 `slotId` 以 `slot_` 开头
- [ ] 锚点 `position` 是 3 元数组、`quaternion` 是 4 元数组
- [ ] 锚点表与场景节点一致（节点真的加进场景、名字等于 slotId）
- [ ] 锚点互不重叠（间距 > 0.3 m）
- [ ] 动态光源走 `ctx.lighting.request()`
- [ ] 投影光源 ≤ 1
- [ ] **不含可交互部件**（`userData.interactive` 为 0）
- [ ] `unmount()` 归还光源配额 + 释放全部资源
- [ ] 体检通过
