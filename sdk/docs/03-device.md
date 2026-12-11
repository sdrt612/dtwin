# 设备插件契约

设备插件负责**自身的几何、材质、动画**，并通过 `meta.capabilities` 对外声明抽象能力。

---

## 职责边界

| ✓ 该做 | ✗ 不该做 |
| --- | --- |
| 自身几何 / 材质 / 贴图 | 自行声明动态光源（用自发光 + 宿主 Bloom） |
| 响应指令做表现（动画 / 发光） | 写 Raycaster（用 `tagInteractive` 打标） |
| 声明 `parts` / `actions` / `states` | 做业务裁决（是否允许操作由逻辑服务决定） |
| `unmount()` 释放全部资源 | 直接操作宿主 DOM（用 `ctx.ui.createAnchorLabel`） |
| | 打包 three（由宿主 Import Maps 提供） |

---

## 最小可用设备

```js
import * as THREE from 'three';
import { MsgType, Layers, tagInteractive } from '@twin/sdk';

export const meta = {
  type: 'device',
  name: 'my-cabinet',
  version: '1.0.0',
  label: '我的开关柜',
  engineCompatibility: { sdk: '^1.0.0', three: '>=0.165.0 <0.175.0' },
  viewpoints: {
    front: { position: [0, 1.4, 2.6], target: [0, 1.0, 0] }
  },
  sockets: [
    { id: 'bus_in', label: '进线口', position: [-0.2, 2.0, 0] }
  ],
  capabilities: {
    parts: [{ id: 'switch_main', label: '主开关', events: ['click'] }],
    actions: [{ id: 'setSwitch', label: '开关控制', params: { on: { type: 'boolean', default: true } } }],
    states: { switchOn: { type: 'boolean', label: '开关状态' } }
  }
};

export function createPlugin() {
  let ctx = null, group = null, deviceId = 'unknown';
  const owned = { geos: [], mats: [], textures: [], labels: [], timers: [] };
  const state = { switchOn: true };
  const anim = { lever: 0, leverTarget: 0 };
  let pivot = null;
  let lastSeq = -1;

  return {
    async mount(_ctx, config) {
      ctx = _ctx;
      group = ctx.group;
      deviceId = config?.id || meta.name;

      // 柜体
      const geo = new THREE.BoxGeometry(0.8, 2.0, 0.8);
      geo.translate(0, 1.0, 0);
      owned.geos.push(geo);
      const mat = new THREE.MeshStandardMaterial({ color: 0x8a9099, roughness: 0.55, metalness: 0.6 });
      owned.mats.push(mat);
      const body = new THREE.Mesh(geo, mat);
      body.name = 'dev_body';
      body.castShadow = true;
      body.layers.set(Layers.STATIC);
      group.add(body);

      // 可交互把手
      pivot = new THREE.Group();
      pivot.position.set(0, 1.4, 0.45);
      group.add(pivot);
      const lgeo = new THREE.BoxGeometry(0.06, 0.26, 0.05);
      lgeo.translate(0, 0.1, 0);
      owned.geos.push(lgeo);
      const lmat = new THREE.MeshStandardMaterial({ color: 0xd29922 });
      owned.mats.push(lmat);
      const lever = new THREE.Mesh(lgeo, lmat);
      lever.layers.set(Layers.INTERACTIVE);
      pivot.add(lever);
      tagInteractive(lever, { deviceId, partId: 'switch_main', cursor: 'pointer' });

      // 初始状态
      const p = config?.params || {};
      if (typeof p.switchOn === 'boolean') state.switchOn = p.switchOn;
      anim.lever = anim.leverTarget = state.switchOn ? 0 : 1;
      pivot.rotation.x = -anim.lever * (55 * Math.PI / 180);

      ctx.log('info', `设备就绪 ${deviceId}`);
    },

    update(dt) {
      if (Math.abs(anim.lever - anim.leverTarget) > 0.0005) {
        const step = dt / 0.35;
        anim.lever = anim.lever < anim.leverTarget
          ? Math.min(anim.lever + step, anim.leverTarget)
          : Math.max(anim.lever - step, anim.leverTarget);
        pivot.rotation.x = -anim.lever * (55 * Math.PI / 180);
      }
    },

    onCommand(cmd) {
      const p = cmd.payload || {};
      const instant = !!p.instant;

      // 快照不参与 seq 校验（详见 01-protocol.md）
      const isSnapshot = instant === true && cmd.source === 'logic';
      if (!isSnapshot && cmd.seq !== undefined && cmd.seq !== null) {
        if (cmd.seq <= lastSeq) return;
        lastSeq = cmd.seq;
      }

      let handled = false;
      if (cmd.type === MsgType.DEVICE_EXEC && p.action === 'setSwitch') {
        if (typeof p.params?.on === 'boolean') { state.switchOn = p.params.on; handled = true; }
      } else if (cmd.type === MsgType.DEVICE_SET_STATE && p.states) {
        for (const k of Object.keys(p.states)) {
          if (k in state) { state[k] = p.states[k]; handled = true; }
        }
      }
      if (!handled) return;

      anim.leverTarget = state.switchOn ? 0 : 1;
      if (instant) {
        anim.lever = anim.leverTarget;
        pivot.rotation.x = -anim.lever * (55 * Math.PI / 180);
      }
    },

    unmount() {
      for (const t of owned.timers) clearTimeout(t);
      for (const g of owned.geos) g.dispose();
      for (const m of owned.mats) m.dispose();
      for (const t of owned.textures) t.dispose();
      for (const l of owned.labels) l.dispose();
      owned.geos.length = owned.mats.length = owned.textures.length = 0;
      owned.labels.length = owned.timers.length = 0;
      if (group) { group.removeFromParent(); group.clear(); }
      pivot = null;
      ctx = null;
      group = null;
    }
  };
}
```

> 完整版（含告警灯、2D 标签、动画收敛回执）用 `node tools/new-plugin.mjs device <name>` 生成。

---

## meta 字段详解

### viewpoints — 观察视角

```js
viewpoints: {
  front: { position: [0, 1.4, 2.6], target: [0, 1.0, 0] },
  panel: { position: [0.5, 1.5, 1.1], target: [0, 1.4, 0.3] }
}
```

- Sandbox 据此生成视角切换按钮
- `camera.focus` 指令只能引用这里声明的视角（**防穿模的白名单**）
- 坐标是**设备局部坐标**，内核会按设备世界变换换算

### sockets — 接线口

```js
sockets: [
  { id: 'bus_in', label: '母线进线口', position: [-0.2, 2.0, 0] },
  { id: 'bus_out', label: '母线出线口', position: [0.2, 2.0, 0] }
]
```

连线插件按 `deviceId:socketId` 向内核查询世界坐标生成管道。坐标是**设备局部坐标**。

### capabilities.parts — 可交互部件

```js
parts: [
  { id: 'door_front', label: '前柜门', events: ['click'] },
  { id: 'voltage_knob', label: '调压旋钮', events: ['drag'],
    drag: { mode: 'rotate', axis: 'z', range: [0, 270] } }
]
```

- `events` 决定交互插件能产生哪些事件
- `drag` 声明连续交互约束，交互插件据此把屏幕拖拽投影为 **0..1 归一化值**

### capabilities.actions — 可调用动作

```js
actions: [
  { id: 'setBreaker', label: '分合闸控制', params: { closed: { type: 'boolean', default: true } } },
  { id: 'setAlarm', label: '告警灯', params: { level: { type: 'enum', values: ['normal', 'warn', 'fault'] } } },
  { id: 'setVoltage', label: '电压设定', params: { value: { type: 'number', default: 10, unit: 'kV' } } }
]
```

参数类型决定 Sandbox 生成的控件形态：
- `boolean` → 开关
- `enum` → 下拉
- `number` → 滑块 / 数字框
- `string` → 文本框

### capabilities.states — 可同步状态

```js
states: {
  doorOpen: { type: 'boolean', label: '柜门' },
  breakerClosed: { type: 'boolean', label: '断路器' },
  voltage: { type: 'number', label: '电压' },
  alarm: { type: 'string', label: '告警等级' }
}
```

`device.setState` 快照会覆盖这些字段，`device.stateChanged` 回执会带上它们。

---

## 交互打标

```js
import { tagInteractive } from '@twin/sdk';

tagInteractive(mesh, { deviceId, partId: 'switch_main', cursor: 'pointer' });
```

**必须**同时设置图层：

```js
mesh.layers.set(Layers.INTERACTIVE);
```

> 交互插件的 Raycaster 只扫 `Layers.INTERACTIVE`——图层不对就点不中。

### 多个网格共用一个 partId

```js
tagInteractive(door, { deviceId, partId: 'door_front' });
tagInteractive(doorHandle, { deviceId, partId: 'door_front' });
```

点门板或门把手都会产生同一个 `partId` 的事件。

---

## 发光表现（不占光源配额）

设备**不得**自行声明动态光源。告警灯、指示灯用自发光材质，交给宿主统一 Bloom：

```js
const lampMat = new THREE.MeshStandardMaterial({
  color: 0x111111,
  emissive: 0xff2d2d,        // 自发光颜色
  emissiveIntensity: 1.6     // 强度（>1 会被 Bloom 捕获）
});
```

闪烁在 `update(dt)` 里驱动：

```js
blink += dt;
if (state.alarm === 'fault') {
  lampMat.emissiveIntensity = Math.sin(blink * 9) > 0 ? 2.4 : 0.4;
}
```

---

## 2D 托管标签

```js
let label = null;

function buildLabel() {
  label = ctx.ui.createAnchorLabel(group, {
    position: [0, 2.18, 0],
    className: 'twin-label--device',
    html: ''
  });
  owned.labels.push(label);   // 记入 owned，unmount 时释放
  refreshLabel();
}

function refreshLabel() {
  label.setHTML(
    '<div class="twin-label__row">' +
    `<span class="twin-label__dot"></span>` +
    `<b>${deviceId}</b><span>${state.switchOn ? '合闸' : '分闸'}</span></div>`
  );
}
```

可用方法：`setHTML` / `setText` / `setVisible` / `dispose`。

---

## 资源管理

### 实例级资源：全部记入 owned

```js
const owned = { geos: [], mats: [], textures: [], labels: [], timers: [] };

owned.geos.push(new THREE.BoxGeometry(...));
owned.mats.push(new THREE.MeshStandardMaterial(...));
```

### 共享资源：引用计数

批量实例共用几何体 / 材质时，用模块级引用计数，末实例卸载时释放：

```js
// 模块级（跨实例共享）
let sharedGeo = null;
let sharedGeoRefs = 0;

function acquireGeo() {
  if (!sharedGeo) sharedGeo = new THREE.BoxGeometry(...);
  sharedGeoRefs += 1;
  return sharedGeo;
}

function releaseGeo() {
  sharedGeoRefs -= 1;
  if (sharedGeoRefs === 0 && sharedGeo) {
    sharedGeo.dispose();
    sharedGeo = null;
  }
}
```

### 会变色的材质必须实例级克隆

```js
// ✗ 错误：共享材质，改一台导致全部变色
const lampMat = SHARED_LAMP_MAT;

// ✓ 正确：实例级克隆
const lampMat = SHARED_LAMP_MAT.clone();
owned.mats.push(lampMat);
```

---

## unmount 必须彻底

```js
unmount() {
  for (const t of owned.timers) clearTimeout(t);
  for (const g of owned.geos) g.dispose();
  for (const m of owned.mats) m.dispose();
  for (const t of owned.textures) t.dispose();
  for (const l of owned.labels) l.dispose();
  owned.geos.length = owned.mats.length = owned.textures.length = 0;
  owned.labels.length = owned.timers.length = 0;

  if (group) {
    group.removeFromParent();
    group.clear();
  }
  ctx = null;
  group = null;
}
```

体检会**真的卸载一次**并检查 `renderer.info.memory` 增量。泄漏会被判不通过。

---

## 性能预算

| 指标 | 上限 |
| --- | --- |
| 三角面数 | 120,000 |
| DrawCall（自身网格数） | 60 |
| 贴图最大尺寸 | 2048 px |
| 贴图显存估算 | 16 MB |
| `update(dt)` 单帧耗时 | 2 ms |

超出即体检不通过。详见 [07-quality-gate.md](07-quality-gate.md)。

---

## 外部资源

**必须用 `import.meta.url` 解析**——这是唯一会踩的坑：

```js
// ✓ 正确：跟着插件走，复制到哪都能加载
const url = new URL('./tex.png', import.meta.url).href;

// ✗ 错误：相对宿主页面解析，插件一换目录就 404
const url = './tex.png';
```

贴图、`.glb`、`.ktx2`、音频等所有外部文件都适用。

```js
const tex = await new THREE.TextureLoader().loadAsync(
  new URL('./tex.png', import.meta.url).href
);
tex.colorSpace = THREE.SRGBColorSpace;
owned.textures.push(tex);
```

GLB 走 `ctx.loaders.gltf`：

```js
const gltf = await ctx.loaders.gltf.loadAsync(new URL('./model.glb', import.meta.url).href);
group.add(gltf.scene);
```

---

## 调试

```bash
node tools/new-plugin.mjs device my-cabinet --label="我的开关柜"
node start.mjs
# 打开 http://127.0.0.1:38900/?debug=device&url=http://127.0.0.1:38902/my-cabinet/v1/index.js
```

Sandbox 会自动：
- 按 `parts` / `actions` / `states` 生成全部控件
- 按 `viewpoints` 生成视角切换
- 按 `sockets` 渲染接线口标记
- 提供一键体检

**写好 meta 就等于写好调试 UI。**

---

## 检查清单

提交前确认：

- [ ] `meta` 必填字段完整（type / name / version / label / engineCompatibility）
- [ ] `meta.type === 'device'`
- [ ] 可交互部件已 `tagInteractive()` 打标 **且** `layers.set(Layers.INTERACTIVE)`
- [ ] 未自行声明动态光源（发光用 emissive）
- [ ] 未写 Raycaster
- [ ] 未直接操作宿主 DOM
- [ ] 外部资源用 `import.meta.url` 解析
- [ ] `unmount()` 释放全部资源
- [ ] 快照（`instant`）不参与 seq 推进
- [ ] 处理完指令有回执
- [ ] 体检通过
