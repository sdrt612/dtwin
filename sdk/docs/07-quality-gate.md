# 性能与显存准入（Quality Gate）

所有插件入库前必须通过体检。

---

## 运行体检

```bash
node tools/check.mjs <type> <pluginUrl>
```

会打印一个 URL，用浏览器打开它，体检自动跑完并回传结果。

---

## 硬指标

### 设备 / 连线插件

| 指标 | 上限 | 说明 |
| --- | --- | --- |
| 三角面数 | 120,000 | 超出即不通过 |
| DrawCall（自身网格数） | 60 | 每个 Mesh 算一次 |
| 贴图最大尺寸 | 2048 px | 超出即不通过 |
| 贴图显存估算 | 16 MB | 按 `w × h × 4 × 1.33` 估 |
| 违规实时动态光源 | 0 | 设备 / 连线不得声明光源 |
| `update(dt)` 单帧耗时 | 2 ms | 150 帧采样 |
| 全部动作可触发 | 100% | `meta.capabilities.actions` 逐个验证 |
| 连续拖拽约束声明 | 必须 | 有 drag 部件就必须声明 `range` |
| 可交互网格在交互图层 | 100% | `layers.set(Layers.INTERACTIVE)` |
| 卸载后 geometries 增量 | ≤ 0 | **会真的卸载一次验证** |
| 卸载后 textures 增量 | ≤ 0 | 同上 |
| 未直接操作宿主 DOM | 必须 | 只能经 `ctx.ui.createAnchorLabel` |

### 场景插件

| 指标 | 上限 |
| --- | --- |
| 三角面数 | 60,000 |
| 动态光源数 | 配额内 |
| 投影光源数 | 1 |
| 可交互部件 | **0** |
| 锚点重叠 | 间距 > 0.3 m |
| 卸载后显存增量 | ≤ 0 |

---

## 显存泄漏检查

体检会**真的卸载一次**插件，然后检查 `renderer.info.memory` 增量：

```js
const before = { ...k.renderer.info.memory };
await k.unmountPlugin(type, id);
await new Promise((r) => setTimeout(r, 400));
const after = { ...k.renderer.info.memory };

// 增量必须 ≤ 0
after.geometries - before.geometries <= 0
after.textures - before.textures <= 0
```

### 为什么会是负数

共享几何体按引用计数释放时，卸载后增量可能是负数（释放比挂载多）——**这是正常的**。关键是不得为正增量。

### 常见泄漏原因

| 泄漏 | 原因 |
| --- | --- |
| geometries | 忘了 `geometry.dispose()` |
| textures | 忘了 `texture.dispose()`（含 `map` / `emissiveMap` / `normalMap` 等） |
| materials | 忘了 `material.dispose()` |
| 标签 | 忘了 `label.dispose()` |
| 定时器 | 忘了 `clearTimeout` / `clearInterval` |
| 阴影贴图 | 忘了 `light.shadow.map.dispose()` |

---

## 正确的资源管理

### 实例级资源：全部记入 owned

```js
const owned = { geos: [], mats: [], textures: [], labels: [], timers: [] };

owned.geos.push(new THREE.BoxGeometry(...));
owned.mats.push(new THREE.MeshStandardMaterial(...));
owned.textures.push(tex);
owned.labels.push(label);
```

### unmount 彻底释放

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

### 共享资源：引用计数

批量实例共用几何体 / 材质时，末实例卸载才释放：

```js
// 模块级
let sharedGeo = null;
let refs = 0;

function acquire() {
  if (!sharedGeo) sharedGeo = new THREE.BoxGeometry(...);
  refs += 1;
  return sharedGeo;
}

function release() {
  refs -= 1;
  if (refs === 0 && sharedGeo) {
    sharedGeo.dispose();
    sharedGeo = null;
  }
}
```

### 会变色的材质必须实例级克隆

```js
// ✗ 错误：共享材质，改一台导致全部变色
const lampMat = SHARED_LAMP_MAT;

// ✓ 正确
const lampMat = SHARED_LAMP_MAT.clone();
owned.mats.push(lampMat);
```

---

## 性能优化建议

### 三角面数

| 做法 | 效果 |
| --- | --- |
| 用 `BoxGeometry` 代替复杂模型 | 面数极低 |
| 降低球体 / 圆柱的分段数 | 显著减少 |
| 圆角用贴图法线代替真实几何 | 大幅减少 |

### DrawCall

| 做法 | 效果 |
| --- | --- |
| 合并同材质网格 | 减少 draw call |
| 用 `InstancedMesh` 批量实例 | 一次 draw call 画多个 |
| 共享材质 | 减少状态切换 |

### 贴图

| 做法 | 效果 |
| --- | --- |
| 控制在 2048px 内 | 符合预算 |
| 用 KTX2 压缩 | 显存降 4-6 倍 |
| 小部件用小贴图 | 按需分配 |

### update(dt)

| 做法 | 效果 |
| --- | --- |
| 预分配临时对象 | 避免 GC 抖动 |
| 不在 update 里创建对象 | 避免每帧分配 |
| 只在变化时重绘 Canvas 贴图 | 大幅省时 |

```js
// ✗ 错误：每帧分配
update(dt) {
  const v = new THREE.Vector3();   // 每帧 new
}

// ✓ 正确：预分配
const _v3 = new THREE.Vector3();
update(dt) {
  _v3.set(...);
}
```

---

## Canvas 动态贴图

仪表屏这类动态 Canvas 贴图，只在数据变化时重绘：

```js
let meterDirty = true;

function drawMeter() {
  if (!meterDirty) return;   // 没变化就不重绘
  meterDirty = false;
  const g = meterCtx;
  g.clearRect(0, 0, 256, 128);
  // ... 绘制
  meterTex.needsUpdate = true;
}

// 数据变化时标记
onCommand(cmd) {
  if (cmd.payload.action === 'setVoltage') {
    state.voltage = cmd.payload.params.value;
    meterDirty = true;
  }
}

// update 里按需重绘
update(dt) {
  drawMeter();
}
```

---

## 体检不通过怎么办

看具体哪一项：

| 失败项 | 排查方向 |
| --- | --- |
| 三角面数超限 | 降低分段数、简化模型 |
| DrawCall 超限 | 合并网格、用 InstancedMesh |
| 贴图超限 | 缩小尺寸、用 KTX2 |
| 违规动态光源 | 设备/连线不该有光源，改用 emissive |
| update 耗时超限 | 预分配对象、避免每帧重绘 |
| 动作无法触发 | 检查 `onCommand` 是否处理该 action |
| 拖拽约束缺失 | `parts` 里有 drag 就要声明 `range` |
| 交互图层错误 | `layers.set(Layers.INTERACTIVE)` |
| 显存泄漏 | 检查 `unmount()` 是否释放全部资源 |
| 操作宿主 DOM | 改用 `ctx.ui.createAnchorLabel` |
| 锚点重叠 | 调整 `SLOT_DEFS` 位置 |

---

## 检查清单

- [ ] 三角面数在预算内
- [ ] DrawCall 在预算内
- [ ] 贴图尺寸 ≤ 2048px、显存 ≤ 16 MB
- [ ] 设备 / 连线无动态光源
- [ ] `update(dt)` 单帧 ≤ 2 ms
- [ ] 全部 `actions` 可触发
- [ ] drag 部件声明了 `range`
- [ ] 可交互网格在 `Layers.INTERACTIVE`
- [ ] `unmount()` 释放全部资源（显存增量 ≤ 0）
- [ ] 未直接操作宿主 DOM
