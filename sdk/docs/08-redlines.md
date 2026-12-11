# 红线清单

**写插件之前必读。** 违反红线的插件会被内核拒绝挂载，或在体检时判不通过。

---

## 通用红线（所有插件）

### 1. 不得打包 three

```js
// ✓ 正确：由宿主 Import Maps 提供
import * as THREE from 'three';
import { MsgType } from '@twin/sdk';

// ✗ 错误：把 three 打进插件
import * as THREE from './vendor/three.module.js';
```

宿主保证全局唯一 three 实例，插件之间共享。打包一份会导致多实例冲突。

### 2. 不得直接操作宿主 DOM

```js
// ✗ 错误
document.body.appendChild(myLabel);
document.getElementById('app').innerHTML = '...';

// ✓ 正确：用托管标签
const label = ctx.ui.createAnchorLabel(group, {
  position: [0, 2.2, 0],
  className: 'twin-label--device',
  html: '<div>...</div>'
});
owned.labels.push(label);   // 记入 owned，unmount 时释放
```

### 3. unmount() 必须释放全部资源

```js
unmount() {
  for (const t of owned.timers) clearTimeout(t);
  for (const g of owned.geos) g.dispose();
  for (const m of owned.mats) m.dispose();
  for (const t of owned.textures) t.dispose();
  for (const l of owned.labels) l.dispose();
  owned.geos.length = owned.mats.length = owned.textures.length = 0;
  owned.labels.length = owned.timers.length = 0;

  if (group) { group.removeFromParent(); group.clear(); }
  ctx = null;
  group = null;
}
```

体检会**真的卸载一次**验证，泄漏即不通过。

### 4. 外部资源必须用 import.meta.url 解析

```js
// ✓ 正确：跟着插件走，复制到哪都能加载
const url = new URL('./tex.png', import.meta.url).href;

// ✗ 错误：相对宿主页面解析，插件一换目录就 404
const url = './tex.png';
```

贴图、`.glb`、`.ktx2`、音频等所有外部文件都适用。

### 5. 快照不得参与 seq 推进

```js
const isSnapshot = instant === true && cmd.source === 'logic';
if (!isSnapshot && cmd.seq !== undefined && cmd.seq !== null) {
  if (cmd.seq <= lastSeq) return;   // 丢弃过期包
  lastSeq = cmd.seq;
}
// 快照：无条件接受，且不推进 lastSeq
```

如果快照也推进 `lastSeq`，会把 `lastSeq` 推到较高值，导致后续正常指令被误判为过期包丢弃，**3D 画面不更新**。

> **这是实际踩过的坑。**

### 6. 处理完指令必须回执

```js
function ack(cmdId, seq, instant) {
  ctx.bus.publish({
    type: MsgType.DEVICE_STATE_CHANGED,
    source: `device:${deviceId}`,
    target: 'logic',
    cmdId: cmdId || null,
    seq: seq ?? null,
    payload: { deviceId, states: { ...state }, instant: !!instant }
  });
}
```

### 7. 不得暴露底层 3D 操作

只能通过 `meta.capabilities` 暴露抽象能力：

```js
// ✓ 正确
actions: [{ id: 'setBreaker', params: { closed: { type: 'boolean' } } }]
states: { breakerClosed: { type: 'boolean' } }

// ✗ 错误：暴露 Mesh 变换 / 材质属性
actions: [{ id: 'setMeshRotationY', params: { deg: { type: 'number' } } }]
actions: [{ id: 'setMaterialColor', params: { rgb: { type: 'string' } } }]
```

编排层（Studio 画布 / 装配台）会拒绝未在能力清单中声明的操作。

### 8. payload 必须是纯 JSON

```js
// ✗ 错误：不能放函数 / 循环引用 / 类实例
payload: { handler: () => {}, node: someObject }

// ✓ 正确
payload: { deviceId: 'cab_01', partId: 'breaker_main' }
```

---

## 设备插件红线

### 1. 不得自行声明动态光源

```js
// ✗ 错误
group.add(new THREE.PointLight());

// ✓ 正确：用自发光材质，交给宿主统一 Bloom
const lampMat = new THREE.MeshStandardMaterial({
  color: 0x111111,
  emissive: 0xff2d2d,
  emissiveIntensity: 1.6
});
```

### 2. 不得写 Raycaster

```js
// ✗ 错误
const ray = new THREE.Raycaster();
ray.setFromCamera(ndc, camera);

// ✓ 正确：打标，交互插件负责拾取
tagInteractive(mesh, { deviceId, partId: 'switch_main', cursor: 'pointer' });
mesh.layers.set(Layers.INTERACTIVE);
```

### 3. 交互打标必须配对图层

```js
tagInteractive(mesh, { deviceId, partId: 'switch_main' });
mesh.layers.set(Layers.INTERACTIVE);   // ← 必须
```

图层不对，交互插件的 Raycaster 扫不到，点不动。

### 4. 不得做业务裁决

```js
// ✗ 错误：设备自己判断能不能操作
onCommand(cmd) {
  if (state.doorOpen && !state.breakerClosed) return;   // 联锁规则不该在这里
  // ...
}

// ✓ 正确：收到指令就做表现，裁决由逻辑服务负责
onCommand(cmd) {
  state.breakerClosed = cmd.payload.params.closed;
  applyState();
}
```

### 5. 会变色的材质必须实例级克隆

```js
// ✗ 错误：共享材质，改一台导致全部变色
const lampMat = SHARED_LAMP_MAT;

// ✓ 正确
const lampMat = SHARED_LAMP_MAT.clone();
owned.mats.push(lampMat);
```

---

## 场景插件红线

### 1. 必须实现 getSlots()

```js
getSlots() {
  return slots.map((s) => ({ ...s }));
}
```

这是设备磁吸的基准，场景插件的核心职责。

### 2. 锚点 slotId 必须以 slot_ 开头

```js
// ✓ 正确
{ slotId: 'slot_cab_01', position: [-1.4, 0, 0], rotationY: 0, bounds: [0.8, 2.0, 0.8] }

// ✗ 错误
{ slotId: 'cab_01', ... }
```

### 3. 锚点必须真的在场景里

```js
const node = new THREE.Object3D();
node.name = def.slotId;              // 名字必须等于 slotId
node.position.fromArray(def.position);
root.add(node);                       // 必须真的加进场景
```

内核会校验锚点表与场景节点一致。

### 4. 锚点不得重叠

两台设备不能磁吸到同一位置，体检要求间距 > 0.3 m。

### 5. 动态光源必须走配额

```js
// ✗ 错误：绕过配额
ctx.scene.add(new THREE.PointLight());

// ✓ 正确
root.add(light);
const r = ctx.lighting.request(light);
if (!r.ok) ctx.log('warn', `光源配额申请失败：${r.reason}`);
```

### 6. 投影光源不超过 1 个

阴影贴图很贵，只允许主照明投影。

### 7. 不得包含可交互部件

```js
// ✗ 错误：场景不该有交互部件
tagInteractive(someMesh, { deviceId, partId: 'x' });

// ✓ 正确：设备是独立插件，场景只提供锚点
```

体检会检查 `userData.interactive` 数量必须为 0。

### 8. unmount 必须归还光源配额

```js
unmount() {
  ctx?.lighting.release(light);
  if (light.shadow?.map) light.shadow.map.dispose();
  light.dispose?.();
}
```

---

## 连线插件红线

### 1. 不读设备内部状态

```js
// ✗ 错误
const rec = ctx.kernel.plugins.get('device:cab_01');
if (rec.instance.state.energized) { ... }

// ✓ 正确：只查 socket 世界坐标，是否带电由 connector.exec 决定
const pos = ctx.kernel.getSocketWorldPosition(deviceId, socketId);
```

### 2. 不做业务裁决

是否带电、流向何方**完全由 `connector.exec` 决定**，连线插件只负责表现。

### 3. 不私加实时光源

```js
// ✗ 错误
group.add(new THREE.PointLight(0x35c8ff));

// ✓ 正确：自发光 Shader + 宿主 Bloom
const mat = new THREE.ShaderMaterial({ uniforms, vertexShader, fragmentShader });
```

### 4. 几何必须不可拾取

```js
tube.layers.set(Layers.STATIC);   // 连线不该被点中
```

### 5. Shader 必须包含色彩空间片段

```glsl
gl_FragColor = vec4(col, 1.0);
#include <tonemapping_fragment>
#include <colorspace_fragment>
```

否则颜色与场景其他部分不一致。

### 6. 相位必须有溢出保护

```js
if (phase > 1e4) phase -= 1e4;
if (phase < -1e4) phase += 1e4;
```

长时间运行后浮点精度会劣化。

---

## 交互插件红线

### 1. 只翻译物理操作，不写业务规则

```js
// ✓ 正确：只上报事件
ctx.bus.publish({
  type: MsgType.INTERACT_CLICK,
  source: `interaction:${meta.name}`,
  target: 'logic',
  payload: { deviceId: hit.deviceId, partId: hit.partId }
});

// ✗ 错误：交互插件自己判断能不能操作
if (canOperate(hit.deviceId, hit.partId)) { /* ... */ }
```

### 2. 不直接调用设备方法

```js
// ✗ 错误
const rec = ctx.kernel.plugins.get('device:cab_01');
rec.instance.toggleSwitch();

// ✓ 正确：只上报事件，由逻辑服务裁决后下发指令
emit(MsgType.INTERACT_CLICK, hit);
```

### 3. 拾取必须只扫交互图层

```js
_ray.layers.set(Layers.INTERACTIVE);   // 必须
```

否则会拾取到装饰物。

### 4. 必须用 findInteractiveAncestor 归属部件

```js
// ✓ 正确
const info = findInteractiveAncestor(h.object);
// 返回 { node, deviceId, partId, drag, cursor }

// ✗ 错误：自己读 userData（结构是扁平的，容易写错）
const partId = h.object.userData.part.partId;
```

### 5. 拖拽部件时必须禁用视角控制

```js
controls.enabled = false;   // 否则会同时旋转视角
```

### 6. unmount 必须注销全部监听 + 还原样式

```js
unmount() {
  for (const off of listeners) off();
  listeners.length = 0;
  if (ctx?.canvas) {
    ctx.canvas.style.cursor = '';
    ctx.canvas.style.touchAction = prevTouchAction;
    ctx.canvas.style.userSelect = prevUserSelect;
  }
  try { controls?.dispose(); } catch (e) { /* noop */ }
}
```

交互插件可运行时热插拔，残留会污染下一个插件。

### 7. 触屏必须禁用浏览器默认手势

```js
ctx.canvas.style.touchAction = 'none';
ctx.canvas.style.userSelect = 'none';
```

否则会滚动 / 缩放页面。

---

## 逻辑服务红线

### 1. 不依赖 Three.js 与 DOM

逻辑服务是**无头**进程，可直接用 JSON 序列断言。

### 2. seq 必须始终单调递增

```js
const nextSeq = () => ++seq;   // 只增不减

// ✗ 绝对不要重置
if (req.url === '/reset') {
  state = initialState();
  seq = 0;          // ← 不要
}
```

客户端已应用的 seq 可能更大，重置后下发的指令会被当作过期包丢弃。

### 3. 客户端接入时必须下发 instant 快照

```js
ws.send(JSON.stringify(cmd('device.setState', `device:${deviceId}`, {
  deviceId, states: { ...st }, instant: true   // 强制 instant
})));
```

重连时不该重播过渡动画。

### 4. 只处理 interact.* 事件

```js
if (!env.type.startsWith('interact.')) return;
```

### 5. 不跳过协议直接调插件

只能下发标准指令（`device.exec` / `connector.exec` / `scene.exec` / `camera.focus`）。

---

## 提交前自查

```bash
node tools/check.mjs <type> <pluginUrl>
```

| 类型 | 必查红线 |
| --- | --- |
| 通用 | 不打包 three / 不碰宿主 DOM / unmount 彻底 / import.meta.url / 快照不推进 seq / 有回执 / 不暴露底层 3D / payload 纯 JSON |
| 设备 | 无动态光源 / 无 Raycaster / 打标配图层 / 不做裁决 / 变色材质克隆 |
| 场景 | 有 getSlots() / slot_ 前缀 / 锚点在场景里 / 不重叠 / 光源走配额 / 投影 ≤1 / 无交互部件 / 归还配额 |
| 连线 | 不读设备状态 / 不做裁决 / 无光源 / 不可拾取 / Shader 含色彩空间片段 / 相位溢出保护 |
| 交互 | 不写业务规则 / 不调设备方法 / 只扫交互图层 / 用 findInteractiveAncestor / 拖拽禁视角 / unmount 彻底 / 触屏禁默认手势 |
| 逻辑 | 无头 / seq 不重置 / instant 快照 / 只处理 interact.* / 不跳过协议 |
