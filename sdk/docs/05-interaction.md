# 交互插件契约

交互插件把**物理操作翻译成标准 `interact.*` 事件**上报总线。

---

## 职责边界

| ✓ 该做 | ✗ 不该做 |
| --- | --- |
| 把物理操作翻译成 `interact.*` 事件 | 写任何业务规则 |
| 拾取可交互部件 | 直接调用设备方法 |
| 管理视角（轨道 / 缩放 / 运镜） | 做业务裁决（是否允许操作由逻辑服务决定） |
| `unmount()` 注销全部监听 | 留 DOM 监听或样式残留 |

---

## 最小可用交互

```js
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { MsgType, Layers, findInteractiveAncestor } from '@twin/sdk';

export const meta = {
  type: 'interaction',
  name: 'my-input',
  version: '1.0.0',
  label: '我的交互',
  engineCompatibility: { sdk: '^1.0.0', three: '>=0.165.0 <0.175.0' },
  capabilities: {
    inputs: ['mouse', 'wheel', 'keyboard'],
    events: [MsgType.INTERACT_CLICK, MsgType.INTERACT_HOVER]
  }
};

export function createPlugin() {
  let ctx = null, controls = null, interactiveRoot = null;
  const listeners = [];
  const _ndc = new THREE.Vector2();
  const _ray = new THREE.Raycaster();
  const pointer = { x: 0, y: 0, downX: 0, downY: 0, downTime: 0, isDown: false, moved: false };

  function addListener(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    listeners.push(() => target.removeEventListener(type, fn, opts));
  }

  /** 只扫交互图层，命中后沿 parent 链找首个 interactive 节点 */
  function pick(clientX, clientY) {
    const rect = ctx.canvas.getBoundingClientRect();
    _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    _ray.setFromCamera(_ndc, ctx.camera);
    _ray.layers.set(Layers.INTERACTIVE);
    if (!interactiveRoot) return null;
    const hits = _ray.intersectObject(interactiveRoot, true);
    for (const h of hits) {
      const info = findInteractiveAncestor(h.object);
      if (info) return info;
    }
    return null;
  }

  function emit(type, hit, extra = {}) {
    ctx.bus.publish({
      type,
      source: `interaction:${meta.name}`,
      target: 'logic',
      payload: { deviceId: hit.deviceId, partId: hit.partId, ...extra }
    });
  }

  function onPointerDown(e) {
    if (e.button !== 0) return;
    pointer.isDown = true;
    pointer.moved = false;
    pointer.downX = e.clientX;
    pointer.downY = e.clientY;
    pointer.downTime = performance.now();
  }

  function onPointerMove(e) {
    if (!pointer.isDown) return;
    if (Math.hypot(e.clientX - pointer.downX, e.clientY - pointer.downY) > 5) pointer.moved = true;
  }

  function onPointerUp(e) {
    if (!pointer.isDown) return;
    pointer.isDown = false;
    if (pointer.moved || performance.now() - pointer.downTime > 350) return;
    const hit = pick(e.clientX, e.clientY);
    if (hit) emit(MsgType.INTERACT_CLICK, hit);
  }

  return {
    async mount(_ctx) {
      ctx = _ctx;
      interactiveRoot = ctx.kernel?.root || ctx.scene;
      controls = new OrbitControls(ctx.camera, ctx.canvas);
      controls.enableDamping = true;
      controls.maxPolarAngle = Math.PI / 2 - 0.02;

      const opts = { passive: true };
      addListener(ctx.canvas, 'pointerdown', onPointerDown, opts);
      addListener(ctx.canvas, 'pointermove', onPointerMove, opts);
      addListener(ctx.canvas, 'pointerup', onPointerUp, opts);
    },

    update() {},

    onCommand(cmd) {
      if (cmd.type === MsgType.CAMERA_FOCUS) { /* 运镜 */ }
    },

    unmount() {
      for (const off of listeners) off();
      listeners.length = 0;
      try { controls?.dispose(); } catch (e) { /* noop */ }
      controls = null;
      interactiveRoot = null;
      ctx = null;
    }
  };
}
```

> 完整版（含双击、hover、连续拖拽、运镜）用 `node tools/new-plugin.mjs interaction <name>` 生成。

---

## 拾取：只扫交互图层

```js
_ray.layers.set(Layers.INTERACTIVE);
const hits = _ray.intersectObject(interactiveRoot, true);
```

**必须**设 `layers.set(Layers.INTERACTIVE)`，否则会拾取到装饰物。

### findInteractiveAncestor

```js
const info = findInteractiveAncestor(h.object);
// 返回 { node, deviceId, partId, drag, cursor } 或 null
```

沿 parent 链向上找首个 `userData.interactive === true` 的节点。这样一个部件的多个子网格都能正确归属。

> **注意**：`userData` 是**扁平结构**（`userData.deviceId` / `userData.partId` / `userData.drag`），不是 `userData.part.xxx`。

---

## 连续拖拽

设备在 `meta.capabilities.parts` 里声明拖拽约束：

```js
{ id: 'voltage_knob', events: ['drag'], drag: { mode: 'rotate', axis: 'z', range: [0, 270] } }
```

交互插件据此把屏幕拖拽投影为 **0..1 归一化值**：

```js
import { DragPhase, normalizeDrag } from '@twin/sdk';

function startDrag(hit, clientX, clientY) {
  const d = hit.drag;
  if (!d) return false;
  drag = { hit, constraint: d, startX: clientX, startY: clientY,
           startValue: d.range ? d.range[0] : 0, value: d.range ? d.range[0] : 0 };
  controls.enabled = false;   // 拖拽部件时禁用视角控制
  emit(MsgType.INTERACT_DRAG, hit, {
    phase: DragPhase.START,
    value: normalizeDrag(drag.startValue, d.range),
    constraint: { mode: d.mode, axis: d.axis, range: d.range }
  });
  return true;
}

function moveDrag(clientX, clientY) {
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
```

拖拽部件时**必须** `controls.enabled = false`，否则会同时旋转视角。

---

## 手感参数

```js
const CLICK_MAX_MOVE = 5;         // px，超过则视为拖拽视角
const CLICK_MAX_TIME = 350;       // ms，超过则视为长按
const DOUBLE_CLICK_GAP = 300;     // ms，双击判定窗口
const HOVER_THROTTLE = 50;        // ms，hover 节流
const DRAG_PIXELS_PER_UNIT = 220; // 拖满整个 range 需要的像素数
```

触屏要放宽（手指精度低）：

```js
const TAP_MAX_MOVE = 12;
const TAP_MAX_TIME = 400;
```

---

## 相机运镜

响应 `camera.focus` 指令，引用设备声明的 `viewpoints`：

```js
function focusCamera(cmd) {
  const p = cmd.payload || {};
  const rec = ctx.kernel?.plugins?.get(`device:${p.deviceId}`);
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
  const k = fly.t * fly.t * (3 - 2 * fly.t);   // smoothstep
  ctx.camera.position.lerpVectors(fly.fromPos, fly.toPos, k);
  controls.target.lerpVectors(fly.fromTgt, fly.toTgt, k);
  controls.update();
  if (fly.t >= 1) fly = null;
}
```

视角坐标是**设备局部坐标**，要用 `matrixWorld` 换算到世界坐标。

---

## 触屏适配

### 必须禁用浏览器默认手势

```js
// mount 时
ctx.canvas.style.touchAction = 'none';
ctx.canvas.style.userSelect = 'none';

// unmount 时还原
ctx.canvas.style.touchAction = prevTouchAction;
ctx.canvas.style.userSelect = prevUserSelect;
```

### 长按替代 hover

触屏没有悬停，用长按触发：

```js
longPressTimer = setTimeout(() => {
  const hit = pick(x, y);
  if (hit) emit(MsgType.INTERACT_HOVER, hit, { enter: true });
}, 500);
```

### 双指手势

```js
controls.touches = { ONE: null, TWO: null };  // 单指/双指都自己处理
controls.enablePan = false;
controls.enableZoom = false;
```

---

## 终端热切换

交互插件可运行时热插拔（换 manifest 的 `interaction.url` 即可），所以 `unmount()` 必须彻底：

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
  controls = null;
  drag = null;
  fly = null;
  interactiveRoot = null;
  ctx = null;
}
```

> **注意**：three 的 `OrbitControls` 构造函数会自己设 `touchAction = 'none'`，`dispose()` 时还原为 `'auto'`。这是它的正常行为。

---

## 调试

交互插件需要**有可交互部件的设备**才能调试。做法：

1. 先开发好设备插件（用 `tagInteractive` 打标）
2. 写一份临时 manifest 把场景 + 设备 + 交互装配起来
3. 打开 `http://127.0.0.1:38900/?manifest=./manifests/test.manifest.json`

---

## 检查清单

- [ ] `meta.type === 'interaction'`
- [ ] `meta.capabilities.inputs` 声明支持的输入形态
- [ ] `meta.capabilities.events` 声明能产生的事件
- [ ] 拾取时 `_ray.layers.set(Layers.INTERACTIVE)`
- [ ] 用 `findInteractiveAncestor` 归属部件（不自己遍历 userData）
- [ ] 不写任何业务规则
- [ ] 不直接调用设备方法
- [ ] 拖拽部件时 `controls.enabled = false`
- [ ] `unmount()` 注销全部监听 + 还原样式
- [ ] 触屏适配：`touchAction = 'none'` + 长按 hover
